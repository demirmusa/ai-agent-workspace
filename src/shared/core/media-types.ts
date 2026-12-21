import { NATIVE_CONTRACT } from '../contract/native-contract.js';

/** Image formats a browser shows in an <img>, by lower-case file extension (with the dot). SVG is listed for serving; it is text, so editors open it as text. */
export const IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = NATIVE_CONTRACT.staticAssets.imageContentTypes;

/**
 * Videos and sounds the editor plays, by lower-case file extension (with the dot). A browser plays a file by what is in it, so some of
 * these play only with certain codecs.
 */
export const PLAYER_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
};
