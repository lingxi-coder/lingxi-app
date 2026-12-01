import { mediaTypes } from './team-media-format.mjs';

export const attachmentLimits = { partBytes: 700 * 1024, fileBytes: 10 * 1024 * 1024, messageFiles: 5, messageBytes: 20 * 1024 * 1024,
  writeParts: 3, readParts: 5 };
export const attachmentTypes = ['image/png', 'image/jpeg', 'application/pdf', 'text/plain', ...mediaTypes];
export const attachmentWriteRequestBytes = 4 * Math.ceil(attachmentLimits.partBytes / 3) * attachmentLimits.writeParts + 4096;
