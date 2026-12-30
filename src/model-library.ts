import { Connection } from "./types";

export const onDeviceId = "on-device";
// Reserved .invalid host: this entry can never reach a network destination,
// even if a code path were to treat it as an ordinary provider.
export const onDeviceConnection: Connection = {
  id: onDeviceId,
  name: "On this device",
  provider: "apple",
  protocol: "compatible",
  baseUrl: "https://on-device.invalid",
  model: "Apple on-device model",
  models: ["Apple on-device model"],
  imageModel: "",
  webSearch: false,
};
export function isOnDevice(connection?: Pick<Connection, "provider">) {
  return connection?.provider === "apple";
}

export function connectionModels(connection: Connection): string[] {
  return [
    ...new Set(
      [connection.model, ...(connection.models || [])]
        .map((m) => m.trim())
        .filter(Boolean),
    ),
  ].slice(0, 500);
}
export function modelChoices(connections: Connection[]) {
  return connections.flatMap((connection) =>
    connectionModels(connection).map((model) => ({
      connection,
      model,
      id: `${connection.id}:${model}`,
    })),
  );
}
// Keep connection identity even when providers share a name or model ID.
export function modelSections(connections: Connection[], search = "") {
  const query = search.trim().toLowerCase();
  return connections
    .map((connection) => ({
      key: connection.id,
      connection,
      data: connectionModels(connection)
        .filter((model) =>
          `${connection.name} ${model}`.toLowerCase().includes(query),
        )
        .map((model) => ({ id: `${connection.id}:${model}`, model })),
    }))
    .filter((section) => section.data.length > 0);
}
export function selectedConnection(
  connection: Connection,
  model?: string,
): Connection {
  if (model && !connectionModels(connection).includes(model))
    throw new Error(
      "This model is no longer in the provider’s saved models. Choose another model.",
    );
  return { ...connection, model: model || connection.model };
}
