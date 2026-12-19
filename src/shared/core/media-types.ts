import { NATIVE_CONTRACT } from '../contract/native-contract.js';

/** Image formats a browser shows in an <img>, by lower-case file extension (with the dot). SVG is listed for serving; it is text, so editors open it as text. */
export const IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = NATIVE_CONTRACT.staticAssets.imageContentTypes;
