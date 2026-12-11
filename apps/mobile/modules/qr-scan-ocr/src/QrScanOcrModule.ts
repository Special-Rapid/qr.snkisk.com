import { NativeModule, requireOptionalNativeModule } from 'expo';
import type { OcrRecognition, SharedImageRecognition } from './QrScanOcr.types';
import { createControlScanRouter } from './control-scan-router';

export type PendingSharedImage = { token: string; sharedAt: number };
export type LocalImageSelection = { kind: 'shared'; token: string } | { kind: 'photo'; uri: string };

declare class QrScanOcrModule extends NativeModule<{ onControlScanRequested: () => void }> {
  recognizeUrlText(uri: string): Promise<OcrRecognition>;
  recognizeSharedImage(uri: string): Promise<SharedImageRecognition>;
  consumeSharedImage(token: string): Promise<string>;
  listPendingSharedImages?(): Promise<PendingSharedImage[]>;
  deleteSharedImage(token: string): Promise<boolean>;
  takeControlScanRequest?(): Promise<number | null>;
}

const nativeModule = requireOptionalNativeModule<QrScanOcrModule>('QrScanOcr');
export const routeControlScanRequest = createControlScanRouter(
  () => nativeModule?.takeControlScanRequest?.() ?? Promise.resolve(null),
);

export function subscribeToControlScanRequests(listener: () => void) {
  if (!nativeModule?.takeControlScanRequest) return undefined;
  return nativeModule.addListener('onControlScanRequested', listener);
}

let localImageSelection: LocalImageSelection | null = null;

export async function listPendingSharedImages() {
  if (!nativeModule?.listPendingSharedImages) return [];
  return nativeModule.listPendingSharedImages();
}

export function selectImageForScan(selection: LocalImageSelection) {
  localImageSelection = selection;
}

export function takeImageForScan() {
  const selection = localImageSelection;
  localImageSelection = null;
  return selection;
}

export function isOcrAvailable() {
  return nativeModule !== null;
}

export async function recognizeUrlText(uri: string) {
  if (!nativeModule) {
    const error = Object.assign(new Error('この機能には更新版のQR Scanアプリが必要です。'), { code: 'ocr_unavailable' });
    throw error;
  }
  return nativeModule.recognizeUrlText(uri);
}

export async function recognizeSharedImage(uri: string) {
  if (!nativeModule) throw unavailableError();
  return nativeModule.recognizeSharedImage(uri);
}

export async function consumeSharedImage(token: string) {
  if (!nativeModule) throw unavailableError();
  return nativeModule.consumeSharedImage(token);
}

export async function deleteSharedImage(token: string) {
  if (!nativeModule) return false;
  return nativeModule.deleteSharedImage(token);
}

function unavailableError() {
  return Object.assign(new Error('この機能には更新版のQR Scanアプリが必要です。'), { code: 'ocr_unavailable' });
}
