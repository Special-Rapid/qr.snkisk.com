export { consumeSharedImage, deleteSharedImage, isOcrAvailable, listPendingSharedImages, recognizeSharedImage, recognizeUrlText, selectImageForScan, takeImageForScan, type LocalImageSelection, type PendingSharedImage } from './src/QrScanOcrModule';
export { routeControlScanRequest, subscribeToControlScanRequests } from './src/QrScanOcrModule';
export type { OcrRecognition, OcrTextBlock, SharedImageBarcode, SharedImageRecognition } from './src/QrScanOcr.types';
