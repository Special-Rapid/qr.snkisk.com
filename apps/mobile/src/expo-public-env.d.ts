// Preserve Expo's static process.env.EXPO_PUBLIC_* lookup during bundling.
declare namespace NodeJS {
  interface ProcessEnv {
    readonly EXPO_PUBLIC_HANDOFF_ORIGIN?: string;
  }
}
