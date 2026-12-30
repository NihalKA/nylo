import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import {
  estimateTokens,
  generateOnDevice,
  onDeviceInstructions,
  onDeviceTurns,
  syncOnDevice,
  type OnDeviceAdapter,
} from "../src/on-device";
import {
  isOnDevice,
  onDeviceConnection,
  onDeviceId,
} from "../src/model-library";
import { parseData, validateConnection } from "../src/domain";
import { emptyData, type Connection, type Message } from "../src/types";
import { mountStore } from "./helpers/store-harness";

const provider: Connection = {
  id: "provider",
  name: "Provider",
  protocol: "openai",
  model: "test-model",
  baseUrl: "https://api.openai.com/v1",
};
const message = (
  role: Message["role"],
  text: string,
  extra: Partial<Message> = {},
): Message => ({
  id: `${role}-${text.slice(0, 12)}`,
  role,
  text,
  createdAt: 1,
  status: "complete",
  ...extra,
});
function fakeModel(
  reply: (call: { history: number; prompt: string }) => {
    snapshots?: string[];
    result?: string;
  },
) {
  const calls: { instructions: string; history: number; prompt: string }[] = [];
  const cancelled: string[] = [];
  let listener: ((e: { token: string; text: string }) => void) | undefined;
  const adapter: OnDeviceAdapter = {
    generate: async (token, instructions, history, prompt) => {
      calls.push({ instructions, history: history.length, prompt });
      const { snapshots = [], result = "" } = reply({
        history: history.length,
        prompt,
      });
      for (const text of snapshots) listener?.({ token, text });
      return result;
    },
    cancel: (token) => void cancelled.push(token),
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };
  return { adapter, calls, cancelled };
}

test("the built-in model is added once, becomes the first default and never displaces a chosen provider", () => {
  const fresh = syncOnDevice(emptyData(), "available");
  assert.equal(fresh.defaultConnectionId, onDeviceId);
  assert.equal(syncOnDevice(fresh, "available"), fresh);
  const existing = {
    ...emptyData(),
    connections: [provider],
    defaultConnectionId: provider.id,
  };
  assert.equal(
    syncOnDevice(existing, "available").defaultConnectionId,
    provider.id,
  );
  assert.equal(syncOnDevice(existing, "not-enabled"), existing);
});

test("a backup restored on an unsupported phone drops the built-in model and picks a usable default", () => {
  const restored = {
    ...emptyData(),
    connections: [onDeviceConnection, provider],
    defaultConnectionId: onDeviceId,
  };
  const next = syncOnDevice(restored, "unsupported");
  assert.deepEqual(next.connections, [provider]);
  assert.equal(next.defaultConnectionId, provider.id);
  // Turning Apple Intelligence off for a while must not lose the choice.
  assert.equal(syncOnDevice(restored, "not-enabled"), restored);
});

test("the built-in entry survives storage and cannot be pointed at a network address", () => {
  const saved = {
    ...emptyData(),
    connections: [onDeviceConnection],
    defaultConnectionId: onDeviceId,
  };
  const loaded = parseData(structuredClone(saved), true);
  assert.equal(isOnDevice(loaded.connections[0]), true);
  assert.equal(
    validateConnection({
      ...onDeviceConnection,
      baseUrl: "https://attacker.example/v1",
    }).baseUrl,
    onDeviceConnection.baseUrl,
  );
});

test("history is trimmed to the newest turns and starts with a question", () => {
  const long = "word ".repeat(500);
  const messages = [
    message("user", "first " + long),
    message("assistant", "one " + long),
    message("user", "second " + long),
    message("assistant", "two"),
    message("user", "now"),
  ];
  const { prompt, history } = onDeviceTurns(messages);
  assert.equal(prompt, "now");
  assert.equal(history[0].role, "user");
  assert.ok(history[0].text.startsWith("second"));
  assert.equal(history.length, 2);
});

test("photos, PDFs and very long messages are refused before anything is accepted", () => {
  assert.throws(
    () =>
      onDeviceTurns([
        message("user", "look", {
          attachments: [
            {
              id: "a",
              name: "a.jpg",
              mimeType: "image/jpeg",
              size: 1,
              data: "AA==",
            },
          ],
        }),
      ]),
    /reads text only/,
  );
  assert.throws(
    () => onDeviceTurns([message("user", "word ".repeat(3000))]),
    /too long/,
  );
});

test("agent instructions stay within the small window and keep the safety rules first", () => {
  const text = onDeviceInstructions({
    id: "agent",
    name: "Planner",
    description: "Plans",
    instructions: "Be kind. ".repeat(2000),
    connectionId: "",
    color: "#2F5BEA",
    memories: [{ id: "m", text: "Likes tea", createdAt: 1 }],
    createdAt: 1,
  });
  assert.ok(estimateTokens(text) <= 901);
  assert.match(text, /^You are a helpful assistant in Nylo.*Refuse help with/);
  assert.match(text, /Your name: Planner/);
});

test("cumulative snapshots become deltas", async () => {
  const model = fakeModel(() => ({ snapshots: ["Hel", "Hello", "Hello you"] }));
  const seen: string[] = [];
  await generateOnDevice(model.adapter, "available", {
    token: "t",
    messages: [message("user", "hi")],
    instructions: "",
    signal: new AbortController().signal,
    onText: (text) => seen.push(text),
  });
  assert.deepEqual(seen, ["Hel", "lo", " you"]);
});

test("a full window retries once without history, and a second failure explains itself", async () => {
  const messages = [
    message("user", "earlier"),
    message("assistant", "reply"),
    message("user", "now"),
  ];
  const run = (model: ReturnType<typeof fakeModel>) =>
    generateOnDevice(model.adapter, "available", {
      token: "t",
      messages,
      instructions: "",
      signal: new AbortController().signal,
      onText: () => {},
    });
  const recovers = fakeModel(({ history }) =>
    history ? { result: "too-long" } : { snapshots: ["ok"] },
  );
  await run(recovers);
  assert.deepEqual(
    recovers.calls.map((c) => c.history),
    [2, 0],
  );
  const fails = fakeModel(() => ({ result: "too-long" }));
  await assert.rejects(run(fails), /too long for the on-device model/);
  assert.equal(fails.calls.length, 2);
});

test("stopping cancels the native run", async () => {
  const controller = new AbortController();
  const model = fakeModel(() => {
    controller.abort();
    return { result: "cancelled" };
  });
  await assert.rejects(
    generateOnDevice(model.adapter, "available", {
      token: "t",
      messages: [message("user", "hi")],
      instructions: "",
      signal: controller.signal,
      onText: () => {},
    }),
    /Response stopped/,
  );
  assert.deepEqual(model.cancelled, ["t"]);
});

test("a new install answers without a key, a prompt or a network request", async () => {
  const model = fakeModel(() => ({ snapshots: ["Hello", "Hello there"] }));
  let prompts = 0,
    keys = 0;
  const h = await mountStore(emptyData(), {
    onDevice: { status: "available", adapter: model.adapter },
    permission: async () => {
      prompts++;
      return false;
    },
    readKey: async () => {
      keys++;
      return "";
    },
  });
  try {
    assert.equal(h.saved().defaultConnectionId, onDeviceId);
    await act(async () => {
      const id = await h.store.newChat();
      await h.store.send(id, "hi");
    });
    const reply = h.saved().conversations[0].messages.at(-1)!;
    assert.equal(reply.text, "Hello there");
    assert.equal(reply.status, "complete");
    assert.equal(h.requests.length, 0);
    assert.equal(prompts, 0);
    assert.equal(keys, 0);
  } finally {
    await h.close();
  }
});

test("adding a first provider moves the default and the chat that has not started", async () => {
  const model = fakeModel(() => ({ snapshots: ["ok"] }));
  const h = await mountStore(emptyData(), {
    onDevice: { status: "available", adapter: model.adapter },
  });
  try {
    await act(async () => {
      const used = await h.store.newChat();
      await h.store.send(used, "hi");
      await h.store.newChat();
      await h.store.saveConnection(provider, "synthetic-key");
    });
    assert.equal(h.saved().defaultConnectionId, provider.id);
    const [blank, used] = h.saved().conversations;
    assert.equal(blank.connectionId, provider.id);
    assert.equal(used.connectionId, onDeviceId);
  } finally {
    await h.close();
  }
});
