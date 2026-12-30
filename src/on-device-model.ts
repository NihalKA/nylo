import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo";
import { OnDeviceAdapter, OnDeviceStatus, OnDeviceTurn } from "./on-device";

type NativeModel = {
  status: () => string;
  generate: (
    token: string,
    instructions: string,
    history: OnDeviceTurn[],
    prompt: string,
    maxTokens: number,
  ) => Promise<string>;
  cancel: (token: string) => void;
  addListener: (
    event: "partial",
    listener: (event: { token: string; text: string }) => void,
  ) => { remove: () => void };
};
const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<NativeModel>("NyloOnDeviceModel")
    : null;
export const onDeviceAdapter: OnDeviceAdapter | null = native
  ? {
      generate: (token, instructions, history, prompt, maxTokens) =>
        native.generate(token, instructions, history, prompt, maxTokens),
      cancel: (token) => native.cancel(token),
      subscribe: (listener) => {
        const subscription = native.addListener("partial", listener);
        return () => subscription.remove();
      },
    }
  : null;
export function onDeviceStatus(): OnDeviceStatus {
  try {
    const status = native?.status();
    return status === "available" ||
      status === "not-enabled" ||
      status === "preparing"
      ? status
      : "unsupported";
  } catch {
    return "unsupported";
  }
}
