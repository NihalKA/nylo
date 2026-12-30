import {
  createResponseClock,
  interruptionMessage,
  nextActionLabels,
  ResponseStage,
  InterruptionReason,
} from "./response-progress";
import {
  pendingAttachmentApproval,
  rememberAttachmentApproval,
} from "./attachment-consent";
import { prepareSend } from "./send-plan";
import { type ReplyValues } from "./interactive-reply";
import { credentialDestination, stageCredential } from "./credentials";
import {
  createCheckpointBarrier,
  createDurableUpdater,
  createSerialExecutor,
} from "./persistence";
import { askPermission, askImageEditPermission } from "./consent";
import {
  generatedEditApproved,
  isGeneratedImage,
  rememberGeneratedEdits,
} from "./generated-edit-consent";
import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AppState } from "react-native";
import { Agent, AppData, Connection, Message, emptyData } from "./types";
import {
  contextMessages,
  conversationTitle,
  createConversation,
  parseData,
  promoteConversation,
  recoverInterrupted,
  systemPrompt,
  uid,
  validateConnection,
  isDeviceCheckConversation,
  reusableConversation,
} from "./domain";
import { readData, readKey, removeKey, writeData, writeKey } from "./storage";
import { safeError } from "./providers";
import { runSDKAgent, type SDKOptions } from "./sdk-engine";
import { isOnDevice, onDeviceId } from "./model-library";
import { generateOnDevice, OnDeviceStatus, syncOnDevice } from "./on-device";
import { onDeviceAdapter, onDeviceStatus } from "./on-device-model";
import { streamingFetch } from "./transport";
import { beginBackgroundResponse } from "./background-response";

type AgentDraft = Omit<Agent, "id" | "createdAt" | "memories">;
type SendOptions = {
  deviceCheck?: true;
  maxOutputTokens?: number;
  tools?: false;
  interactive?: { messageId: string; values: ReplyValues };
  onText?: () => void;
};
type ResponseProgress = {
  stage: ResponseStage;
  startedAt: number;
  backgroundAllowed: boolean;
};
type ActiveResponse = {
  controller: AbortController;
  exclusive: boolean;
  canBackground: () => boolean;
  clock: ReturnType<typeof createResponseClock>;
  interrupt: (reason: InterruptionReason) => void;
  awaitingApproval: boolean;
  acquiringBackground: boolean;
};
type Store = {
  data: AppData;
  onDevice: OnDeviceStatus;
  ready: boolean;
  storageError: string;
  // Any active chat, for app-wide busy guards on shared/destructive operations.
  runningId: string | null;
  runningIds: string[];
  responseProgress: Record<string, ResponseProgress>;
  update: (change: (d: AppData) => AppData) => Promise<void>;
  newChat: (agentId?: string) => Promise<string>;
  saveAgent: (
    draft: AgentDraft,
    id?: string,
    fromChat?: string,
    initialContext?: string,
  ) => Promise<string>;
  saveConnection: (connection: Connection, key: string) => Promise<void>;
  deleteConnection: (id: string) => Promise<void>;
  archiveChat: (id: string, archived: boolean) => Promise<void>;
  deleteChat: (id: string) => Promise<void>;
  send: (
    conversationId: string,
    text: string,
    retry?: boolean,
    onAccepted?: () => void,
    options?: SendOptions,
  ) => Promise<void>;
  stop: (conversationId: string) => void;
  importBackup: (value: unknown) => Promise<void>;
};
const StoreContext = createContext<Store | null>(null);
export function useStore() {
  const s = useContext(StoreContext);
  if (!s) throw new Error("Store missing");
  return s;
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState<AppData>(emptyData);
  const current = useRef(data);
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [onDevice, setOnDevice] = useState<OnDeviceStatus>(onDeviceStatus);
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const runningId = runningIds[0] || null;
  const [responseProgress, setResponseProgress] = useState<
    Store["responseProgress"]
  >({});
  const stagingCredentials = useRef(new Set<string>());
  const credentialOperations = useRef(createSerialExecutor());
  const active = useRef(new Map<string, ActiveResponse>());
  const deletingChats = useRef(new Set<string>());
  const durableUpdate = useRef<ReturnType<
    typeof createDurableUpdater<AppData>
  > | null>(null);
  if (!durableUpdate.current)
    durableUpdate.current = createDurableUpdater<AppData>({
      read: () => current.current,
      write: writeData,
      commit: (next) => {
        current.current = next;
        setData(next);
      },
    });
  const update = async (change: (d: AppData) => AppData) => {
    const operation = durableUpdate.current!(change);
    try {
      await operation;
      setStorageError("");
    } catch {
      setStorageError(
        "Your last change could not be saved. Check device storage, then try again.",
      );
      throw new Error("Could not save on this device.");
    }
  };
  const cleanupRetiredCredentials = async () => {
    const activeIds = new Set(
      current.current.connections.map((c) => c.credentialId || c.id),
    );
    const removed: string[] = [];
    for (const id of current.current.retiredCredentialIds || []) {
      if (!activeIds.has(id) && !stagingCredentials.current.has(id)) {
        try {
          await removeKey(id);
          removed.push(id);
        } catch {
          /* keep retirement journal for retry */
        }
      }
    }
    if (removed.length)
      await update((d) => ({
        ...d,
        retiredCredentialIds: (d.retiredCredentialIds || []).filter(
          (id) => !removed.includes(id),
        ),
      }));
    if (current.current.retiredCredentialIds?.length)
      setStorageError(
        "Some old API keys could not be erased. Reopen Nylo to retry secure cleanup.",
      );
  };
  useEffect(() => {
    if (ready)
      void credentialOperations
        .current(cleanupRetiredCredentials)
        .catch(() => {});
  }, [ready]);
  useEffect(() => {
    let mounted = true;
    readData()
      .then(async (value) => {
        const recovered = recoverInterrupted(value);
        try {
          await writeData(recovered);
        } catch {
          if (mounted)
            setStorageError(
              "Your saved chats are available, but changes cannot be saved. Free some device storage, then reopen Nylo.",
            );
        }
        if (mounted) {
          current.current = recovered;
          setData(recovered);
          setReady(true);
        }
      })
      .catch(() => {
        if (mounted)
          setStorageError(
            "Could not open local data. Your existing data has not been overwritten. Restart the app to try again.",
          );
      });
    const subscription = AppState.addEventListener("change", (state) => {
      // Apple Intelligence can be switched on, or finish downloading, while away.
      if (state === "active") setOnDevice(onDeviceStatus());
      for (const response of active.current.values()) {
        if (
          state === "background" &&
          (response.awaitingApproval ||
            (!response.acquiringBackground && !response.canBackground()))
        )
          response.interrupt("background-unavailable");
        const expired = response.clock.expired();
        if (expired) response.interrupt(expired);
      }
    });
    return () => {
      mounted = false;
      subscription.remove();
      for (const response of active.current.values())
        response.controller.abort();
    };
  }, []);

  useEffect(() => {
    if (ready && syncOnDevice(current.current, onDevice) !== current.current)
      void update((d) => syncOnDevice(d, onDevice)).catch(() => {});
  }, [ready, onDevice, data.connections]);

  const newChat = async (agentId?: string) => {
    if (agentId && agentId === current.current.deviceCheck?.agentId)
      throw new Error("Use Live device check to run this test agent.");
    const agent = current.current.agents.find((a) => a.id === agentId);
    const connectionId =
      agent?.connectionId || current.current.defaultConnectionId;
    const blank = reusableConversation(
      {
        ...current.current,
        conversations: current.current.conversations.filter(
          (c) => !active.current.has(c.id) && !deletingChats.current.has(c.id),
        ),
      },
      connectionId,
      agentId,
    );
    if (blank) return blank.id;
    const conversation = createConversation(connectionId, agentId);
    await update((d) => ({
      ...d,
      conversations: [conversation, ...d.conversations],
    }));
    return conversation.id;
  };
  const archiveChat = async (id: string, archived: boolean) => {
    if (isDeviceCheckConversation(current.current, id))
      throw new Error("This conversation belongs to Live device check.");
    await update((d) => ({
      ...d,
      conversations: d.conversations.map((c) =>
        c.id === id ? { ...c, archived } : c,
      ),
    }));
  };
  const deleteChat = async (id: string) => {
    if (isDeviceCheckConversation(current.current, id))
      throw new Error("This conversation belongs to Live device check.");
    if (active.current.has(id))
      throw new Error("Stop this chat’s reply before deleting it.");
    if (deletingChats.current.has(id)) return;
    deletingChats.current.add(id);
    try {
      await update((d) => ({
        ...d,
        conversations: d.conversations.filter((c) => c.id !== id),
        providerConsents: d.providerConsents?.map((consent) => ({
          ...consent,
          generatedImageEditChats: consent.generatedImageEditChats?.filter(
            (chatId) => chatId !== id,
          ),
          attachmentApprovals: consent.attachmentApprovals?.filter(
            (approval) => approval.conversationId !== id,
          ),
        })),
      }));
    } finally {
      deletingChats.current.delete(id);
    }
  };
  const saveAgent = async (
    draft: AgentDraft,
    id?: string,
    fromChat?: string,
    initialContext = "",
  ) => {
    if (id && id === current.current.deviceCheck?.agentId)
      throw new Error("This agent belongs to Live device check.");
    if (fromChat && isDeviceCheckConversation(current.current, fromChat))
      throw new Error(
        "Test conversations cannot be converted to ordinary agents.",
      );
    if (!draft.name.trim()) throw new Error("Give your agent a name.");
    if (fromChat) {
      let created = "";
      await update((d) => {
        const next = promoteConversation(d, fromChat, draft, initialContext);
        created = next.agents.at(-1)!.id;
        return next;
      });
      return created;
    }
    const agentId = id || uid();
    await update((d) => ({
      ...d,
      agents: id
        ? d.agents.map((a) => (a.id === id ? { ...a, ...draft } : a))
        : [
            ...d.agents,
            { ...draft, id: agentId, memories: [], createdAt: Date.now() },
          ],
    }));
    return agentId;
  };
  const saveConnection = (input: Connection, key: string) =>
    credentialOperations.current(async () => {
      if (active.current.size)
        throw new Error("Stop running responses before changing a connection.");
      const connection = validateConnection(input);
      if (isOnDevice(connection))
        throw new Error("The on-device model needs no setup.");
      const previous = current.current.connections.find(
        (c) => c.id === connection.id,
      );
      if (
        !key.trim() &&
        previous &&
        (previous.protocol !== connection.protocol ||
          previous.baseUrl !== connection.baseUrl)
      )
        throw new Error(
          "Enter the API key again when changing a provider or endpoint.",
        );
      const previousId = previous?.credentialId || previous?.id;
      const nextId = key.trim() ? uid() : previousId;
      if (!nextId) throw new Error("Enter your API key.");
      if (
        !key.trim() &&
        !(await readKey(nextId, credentialDestination(connection)))
      )
        throw new Error(
          "Re-enter your API key to bind it securely to this provider.",
        );
      const replacesOnDevice = (d: AppData) =>
        !previous && d.defaultConnectionId === onDeviceId;
      const activate = async () => {
        await update((d) => ({
          ...d,
          connections: [
            ...d.connections.filter((c) => c.id !== connection.id),
            { ...connection, credentialId: nextId },
          ],
          retiredCredentialIds: [
            ...(d.retiredCredentialIds || []).filter((id) => id !== nextId),
            ...(previousId && previousId !== nextId ? [previousId] : []),
          ],
          providerConsents: (d.providerConsents || []).filter(
            (c) =>
              !previousId ||
              previousId === nextId ||
              c.credentialId !== previousId,
          ),
          // Adding a provider is a clear choice; replacing one is not.
          defaultConnectionId:
            !d.defaultConnectionId || replacesOnDevice(d)
              ? connection.id
              : d.defaultConnectionId,
          // Chats that have not started yet follow the new default.
          conversations: replacesOnDevice(d)
            ? d.conversations.map((c) =>
                c.connectionId === onDeviceId && !c.messages.length && !c.model
                  ? { ...c, connectionId: connection.id }
                  : c,
              )
            : d.conversations,
        }));
      };
      if (key.trim()) {
        stagingCredentials.current.add(nextId);
        try {
          await stageCredential({
            journal: () =>
              update((d) => ({
                ...d,
                retiredCredentialIds: [
                  ...(d.retiredCredentialIds || []),
                  nextId,
                ],
              })),
            write: () =>
              writeKey(nextId, key.trim(), credentialDestination(connection)),
            activate,
            rollback: () => removeKey(nextId),
          });
        } finally {
          stagingCredentials.current.delete(nextId);
        }
      } else {
        await activate();
      }
      await cleanupRetiredCredentials();
    });
  const deleteConnection = (id: string) =>
    credentialOperations.current(async () => {
      if (active.current.size)
        throw new Error(
          "Stop the current response before removing a connection.",
        );
      const removed = current.current.connections.find((c) => c.id === id);
      await update((d) => ({
        ...d,
        connections: d.connections.filter((c) => c.id !== id),
        providerConsents: (d.providerConsents || []).filter(
          (c) => c.credentialId !== (removed?.credentialId || removed?.id),
        ),
        retiredCredentialIds: [
          ...(d.retiredCredentialIds || []),
          ...(removed ? [removed.credentialId || removed.id] : []),
        ],
        defaultConnectionId:
          d.defaultConnectionId === id
            ? d.connections.find((c) => c.id !== id)?.id || ""
            : d.defaultConnectionId,
      }));
      await cleanupRetiredCredentials();
    });
  const send = async (
    conversationId: string,
    input: string,
    retry = false,
    onAccepted?: () => void,
    options?: SendOptions,
  ) => {
    if (deletingChats.current.has(conversationId))
      throw new Error("This chat is being deleted.");
    const reserved = isDeviceCheckConversation(current.current, conversationId);
    if (reserved !== !!options?.deviceCheck)
      throw new Error("Run test conversations only from Live device check.");
    if (active.current.has(conversationId))
      throw new Error("This conversation is already responding.");
    if (
      (options?.deviceCheck && active.current.size) ||
      [...active.current.values()].some((run) => run.exclusive)
    )
      throw new Error(
        "Finish the live device check before starting another response.",
      );
    const controller = new AbortController();
    const clock = createResponseClock();
    let backgroundLease: Awaited<
      ReturnType<typeof beginBackgroundResponse>
    > | null = null;
    let interruption: InterruptionReason | undefined;
    const interrupt = (reason: InterruptionReason) => {
      interruption ??= reason;
      controller.abort();
    };
    const response: ActiveResponse = {
      controller,
      exclusive: !!options?.deviceCheck,
      canBackground: () => backgroundLease?.held === true,
      clock,
      interrupt,
      awaitingApproval: true,
      acquiringBackground: false,
    };
    active.current.set(conversationId, response);
    setRunningIds([...active.current.keys()]);
    const progress = (change: Partial<ResponseProgress>) => {
      if (active.current.get(conversationId) !== response) return;
      setResponseProgress((all) => ({
        ...all,
        [conversationId]: { ...all[conversationId], ...change },
      }));
    };
    progress({
      stage: "model",
      startedAt: clock.startedAt,
      backgroundAllowed: false,
    });
    try {
      // Finish any credential/restore transaction that started before reservation.
      await credentialOperations.current(async () => {});
      if (controller.signal.aborted)
        throw new Error("Nothing was sent. Your draft is kept.");
      const prepared = prepareSend(
        current.current,
        conversationId,
        input,
        retry,
        !!options?.deviceCheck,
        options?.interactive,
      );
      input = prepared.input;
      const {
        conversation,
        connection,
        attachments,
        messages,
        agent,
        instructions,
        preservedReplies,
        retryFiles,
      } = prepared;
      const local = isOnDevice(connection);
      const destination = credentialDestination(connection);
      const credentialId = connection.credentialId || connection.id;
      const requestAttachments = messages.flatMap((m) => m.attachments || []);
      const pendingAttachments = pendingAttachmentApproval(
        current.current,
        conversationId,
        connection,
        requestAttachments,
      );
      // The on-device model shares nothing, so there is nothing to approve.
      if (pendingAttachments.length && !local) {
        clock.enter("approval");
        progress({ stage: "approval" });
        if (
          !(await askPermission(
            "Send attached content?",
            `Chat "${conversation.title}": Attached content (${pendingAttachments
              .map((a) => a.name)
              .join(", ")
              .slice(
                0,
                600,
              )}) will be sent with this conversation to ${connection.name} at ${new URL(connection.baseUrl).host}, using ${connection.model}. Attachments may include private information and are included in future messages in this chat. Provider charges and data policies apply.`,
            "Send attachments",
            controller.signal,
          ))
        )
          throw new Error(
            "Nothing was sent. Your draft and attachments are kept.",
          );
      }
      if (
        !local &&
        !(current.current.providerConsents || []).some(
          (c) =>
            c.credentialId === credentialId &&
            c.destination === destination &&
            c.revision === 3,
        )
      ) {
        clock.enter("approval");
        progress({ stage: "approval" });
        const allowed = await askPermission(
          "Share with your AI provider?",
          `From chat "${conversation.title}": Allow Nylo to send conversations to ${connection.name} at ${new URL(connection.baseUrl).host}? This approval is remembered for all chats using this connection. Agent chats also send that agent’s instructions, saved memories and, if enabled, recent chats from that same agent. The provider’s data policies and API charges apply. Reset sharing approval in AI providers at any time.`,
          "Allow & send",
          controller.signal,
        );
        if (!allowed)
          throw new Error("Nothing was sent. Your message is ready to edit.");
        await update((d) => ({
          ...d,
          // A different chat may have approved this provider while we waited.
          // Keep its attachment/image approvals rather than replacing the entry.
          providerConsents: (d.providerConsents || []).some(
            (c) =>
              c.credentialId === credentialId &&
              c.destination === destination &&
              c.revision === 3,
          )
            ? d.providerConsents
            : [
                ...(d.providerConsents || []).filter(
                  (c) => c.credentialId !== credentialId,
                ),
                {
                  credentialId,
                  destination,
                  revision: 3,
                  grantedAt: Date.now(),
                },
              ],
        }));
      }
      const key = local
        ? ""
        : await readKey(
            connection.credentialId || connection.id,
            credentialDestination(connection),
          );
      if (!key && !local)
        throw new Error(
          "Add your API key in Settings. Browser preview keys must be re-entered after a reload.",
        );
      if (
        controller.signal.aborted ||
        (AppState.currentState && AppState.currentState !== "active")
      )
        throw new Error("Return to Nylo to send. Your draft is kept.");
      response.awaitingApproval = false;
      clock.enter("model");
      clock.activity();
      progress({ stage: "model" });
      const assistantId = uid();
      let pending = "";
      let lastFlush = Date.now();
      const checkpoints = createCheckpointBarrier(() => interrupt("storage"));
      let accepted = false;
      const patch = async (
        delta:
          Record<string, unknown> | ((m: Message) => Record<string, unknown>),
      ) =>
        update((d) => ({
          ...d,
          conversations: d.conversations.map((c) =>
            c.id === conversationId
              ? {
                  ...c,
                  updatedAt: Date.now(),
                  messages: c.messages.map((m) =>
                    m.id === assistantId
                      ? {
                          ...m,
                          ...(typeof delta === "function" ? delta(m) : delta),
                        }
                      : m,
                  ),
                }
              : c,
          ),
        }));
      const flush = () => {
        if (!pending) return Promise.resolve();
        const part = pending;
        pending = "";
        lastFlush = Date.now();
        return checkpoints.track(patch((m) => ({ text: m.text + part })));
      };
      const timeout = setInterval(() => {
        const reason = clock.expired();
        if (reason) interrupt(reason);
      }, 1000);
      const flushTimer = setInterval(flush, 200);
      try {
        // Native startup may overlap the Home gesture. Wait for its actual grant
        // before deciding whether this user-initiated request can continue.
        response.acquiringBackground = true;
        try {
          backgroundLease = await beginBackgroundResponse(
            assistantId,
            () => {
              progress({ backgroundAllowed: false });
              // A delayed OS expiration must not cancel a foreground reply.
              // The revoked lease still prevents a later unsupported background.
              if (AppState.currentState === "background")
                interrupt("background-expired");
            },
            controller.signal,
          );
        } finally {
          response.acquiringBackground = false;
        }
        progress({ backgroundAllowed: backgroundLease?.held === true });
        if (AppState.currentState === "background" && !backgroundLease?.held)
          interrupt("background-unavailable");
        if (controller.signal.aborted)
          throw new Error("Return to Nylo to send. Your draft is kept.");
        await update((d) => ({
          ...d,
          providerConsents: rememberAttachmentApproval(
            d,
            conversationId,
            connection,
            requestAttachments,
          ),
          deviceCheck:
            options?.deviceCheck &&
            d.deviceCheck?.streamChatId === conversationId
              ? { ...d.deviceCheck, streamEvents: undefined }
              : d.deviceCheck,
          conversations: d.conversations.map((c) =>
            c.id === conversationId
              ? {
                  ...c,
                  connectionId: connection.id,
                  draft:
                    !retry && !options?.interactive && c.draft === input
                      ? ""
                      : c.draft,
                  draftAttachments:
                    !retry && !options?.interactive ? [] : c.draftAttachments,
                  title: c.messages.length
                    ? c.title
                    : conversationTitle(
                        input || attachments[0]?.name || "Attachment",
                      ),
                  updatedAt: Date.now(),
                  messages: [
                    ...messages,
                    ...preservedReplies,
                    {
                      id: assistantId,
                      role: "assistant",
                      text: "",
                      createdAt: Date.now(),
                      status: "streaming",
                      model: connection.model,
                    },
                  ],
                }
              : c,
          ),
        }));
        accepted = true;
        onAccepted?.();
        if (controller.signal.aborted) throw new Error("Response stopped.");
        const respond = local
          ? (request: SDKOptions) =>
              generateOnDevice(onDeviceAdapter, onDeviceStatus(), {
                ...request,
                token: assistantId,
              })
          : runSDKAgent;
        await respond({
          connection,
          key: key || "",
          messages,
          instructions,
          useTools: !!agent && options?.tools !== false,
          allowCapabilities: options?.tools !== false && !retryFiles.length,
          onStage: (stage) => {
            clock.enter(stage);
            progress({ stage });
          },
          onActivity: () => clock.activity(),
          onFiles: async (files) => {
            if (controller.signal.aborted) throw new Error("Response stopped.");
            await patch((m) => ({
              generatedFiles: [...(m.generatedFiles || []), ...files],
            }));
          },
          onInteractive: async (reply) => {
            if (controller.signal.aborted) throw new Error("Response stopped.");
            await flush();
            if (controller.signal.aborted) throw new Error("Response stopped.");
            try {
              await patch((m) => ({
                interactive: {
                  ...reply,
                  fallbackOffset: m.text.length + (m.text ? 2 : 0),
                },
                text: m.text + (m.text ? "\n\n" : "") + reply.fallback + "\n\n",
              }));
            } catch (error) {
              interrupt("storage");
              throw error;
            }
          },
          onSource: (source) => {
            if (controller.signal.aborted) return;
            checkpoints.track(
              patch((m) => ({
                sources: [
                  ...(m.sources || []).filter((s) => s.url !== source.url),
                  source,
                ].slice(0, 30),
              })),
            );
          },
          onVerified: (capability) => {
            checkpoints.track(
              update((d) => ({
                ...d,
                connections: d.connections.map((c) =>
                  c.id === connection.id
                    ? {
                        ...c,
                        ...(capability === "images"
                          ? { imagesVerifiedAt: Date.now() }
                          : { searchVerifiedAt: Date.now() }),
                      }
                    : c,
                ),
              })),
            );
          },
          approveImageEdit: async (image) => {
            if (AppState.currentState !== "active" || controller.signal.aborted)
              return false;
            if (
              generatedEditApproved(
                current.current,
                conversationId,
                connection,
                image,
              )
            )
              return true;
            response.awaitingApproval = true;
            try {
              const choice = await askImageEditPermission(
                `Chat "${conversation.title}": ${image.name} will be sent to ${connection.name} at ${new URL(connection.baseUrl).host}. Image generation charges may apply.`,
                isGeneratedImage(current.current, conversationId, image),
                controller.signal,
              );
              if (
                choice === "cancel" ||
                controller.signal.aborted ||
                AppState.currentState !== "active"
              )
                return false;
              if (choice === "chat")
                await update((d) => ({
                  ...d,
                  providerConsents: rememberGeneratedEdits(
                    d,
                    conversationId,
                    connection,
                  ),
                }));
              return (
                !controller.signal.aborted && AppState.currentState === "active"
              );
            } finally {
              response.awaitingApproval = false;
            }
          },
          maxOutputTokens: options?.maxOutputTokens,
          signal: controller.signal,
          fetcher: streamingFetch,
          onText: (text) => {
            if (controller.signal.aborted) return;
            options?.onText?.();
            pending += text;
            if (Date.now() - lastFlush > 100) flush();
          },
          onAction: (label) => {
            if (controller.signal.aborted) return;
            checkpoints.track(
              patch((m) => ({ actions: nextActionLabels(m.actions, label) })),
            );
          },
          executeTool: async (call) => {
            if (!agent) throw new Error("No agent selected.");
            const args = JSON.parse(call.arguments);
            if (call.name !== "remember_fact" && call.name !== "forget_fact")
              throw new Error("Unsupported memory action.");
            const currentAgent = current.current.agents.find(
              (a) => a.id === agent.id,
            );
            const change =
              call.name === "remember_fact"
                ? args.text
                : currentAgent?.memories.find((m) => m.id === args.id)?.text;
            if (
              typeof change !== "string" ||
              !change.trim() ||
              change.length > 1000
            )
              throw new Error("Invalid memory change.");
            // A memory decision must be reviewed in the foreground, never via a
            // hidden alert while another app is open.
            if (AppState.currentState !== "active") {
              interrupt("background-unavailable");
              throw new Error("Return to Nylo to review the memory change.");
            }
            response.awaitingApproval = true;
            let allowed = false;
            try {
              allowed = await askPermission(
                call.name === "remember_fact"
                  ? "Save this memory?"
                  : "Forget this memory?",
                `Chat "${conversation.title}" · ${agent.name}: ${change}`,
                call.name === "remember_fact" ? "Save memory" : "Forget",
                controller.signal,
              );
            } finally {
              response.awaitingApproval = false;
            }
            if (controller.signal.aborted || AppState.currentState !== "active")
              throw new Error(
                "Response stopped. Return to Nylo to review memory changes.",
              );
            if (!allowed)
              return JSON.stringify({ approved: false, changed: false });
            let output = "";
            await update((d) => ({
              ...d,
              agents: d.agents.map((a) => {
                if (a.id !== agent.id) return a;
                if (call.name === "remember_fact") {
                  if (
                    typeof args.text !== "string" ||
                    !args.text.trim() ||
                    args.text.length > 1000
                  )
                    throw new Error("Invalid memory.");
                  const existing = a.memories.find(
                    (m) =>
                      m.text.toLowerCase() === args.text.trim().toLowerCase(),
                  );
                  if (existing) {
                    output = JSON.stringify({ saved: true, id: existing.id });
                    return a;
                  }
                  if (a.memories.length >= 50)
                    throw new Error("Memory is full.");
                  const memory = {
                    id: uid(),
                    text: args.text.trim(),
                    createdAt: Date.now(),
                  };
                  output = JSON.stringify({ saved: true, id: memory.id });
                  return { ...a, memories: [...a.memories, memory] };
                }
                if (
                  call.name === "forget_fact" &&
                  typeof args.id === "string"
                ) {
                  if (a.memories.find((m) => m.id === args.id)?.text !== change)
                    throw new Error(
                      "This memory changed. Review it before trying again.",
                    );
                  output = JSON.stringify({ forgotten: true });
                  return {
                    ...a,
                    memories: a.memories.filter((m) => m.id !== args.id),
                  };
                }
                throw new Error("Unsupported local tool.");
              }),
            }));
            return output;
          },
        });
        await flush();
        await checkpoints.finish();
        if (controller.signal.aborted) throw new Error("Response stopped.");
        await patch({ status: "complete" });
      } catch (error) {
        if (!accepted) throw error;
        await flush();
        await checkpoints.finish().catch(() => {});
        await patch({
          status: controller.signal.aborted ? "interrupted" : "error",
          error: controller.signal.aborted
            ? interruptionMessage(interruption || "stopped", clock.stage)
            : safeError(error, key || ""),
        }).catch(() => {});
      } finally {
        clearInterval(timeout);
        clearInterval(flushTimer);
        backgroundLease?.release();
      }
    } finally {
      if (active.current.get(conversationId) === response) {
        active.current.delete(conversationId);
        setRunningIds([...active.current.keys()]);
        setResponseProgress((all) => {
          const next = { ...all };
          delete next[conversationId];
          return next;
        });
      }
    }
  };
  const importBackup = (value: unknown) =>
    credentialOperations.current(async () => {
      if (active.current.size)
        throw new Error("Stop the current response before restoring a backup.");
      const imported = parseData(value);
      const retired = [
        ...(current.current.retiredCredentialIds || []),
        ...current.current.connections.map((c) => c.credentialId || c.id),
      ];
      await update(() => ({
        ...imported,
        retiredCredentialIds: [...new Set(retired)],
      }));
      await cleanupRetiredCredentials();
    });
  return (
    <StoreContext.Provider
      value={{
        data,
        onDevice,
        ready,
        storageError,
        runningId,
        runningIds,
        responseProgress,
        update,
        newChat,
        saveAgent,
        saveConnection,
        deleteConnection,
        archiveChat,
        deleteChat,
        send,
        stop: (id) => active.current.get(id)?.interrupt("stopped"),
        importBackup,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}
