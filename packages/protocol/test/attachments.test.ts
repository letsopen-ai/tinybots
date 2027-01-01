import { describe, expect, it } from "vitest";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
  OWNER_IMAGE_MIME_TYPES,
  OWNER_VIDEO_MIME_TYPES,
  attachmentIdsFromInput,
  reuseAttachmentMessageIdFromInput,
  type ApiAttachment,
  type ApiMessage,
} from "../src/api";

describe("owner attachment protocol", () => {
  it("keeps bytes out of message metadata and exposes safe image mime types", () => {
    expect(OWNER_IMAGE_MIME_TYPES).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
    ]);
    const attachment: ApiAttachment = {
      id: "att_1",
      name: "photo.png",
      mimeType: "image/png",
      size: 123,
      kind: "image",
      width: 10,
      height: 20,
      createdAt: 1,
    };
    const message: ApiMessage = {
      id: "msg_1",
      sessionId: "sess_1",
      role: "user",
      text: "",
      attachments: [attachment],
      createdAt: 2,
    };
    expect(message.attachments?.[0]).toEqual(attachment);
    expect(JSON.stringify(message)).not.toContain("base64");
    expect(MAX_ATTACHMENT_BYTES).toBe(6 * 1024 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBeLessThan(8 * 1024 * 1024);
  });

  it("exposes safe video mime types and keeps video attachments metadata-only", () => {
    expect(OWNER_VIDEO_MIME_TYPES).toEqual([
      "video/mp4",
      "video/quicktime",
      "video/webm",
      "video/x-m4v",
      "video/3gpp",
    ]);
    const video: ApiAttachment = {
      id: "att_video_1",
      name: "clip.mp4",
      mimeType: "video/mp4",
      size: 2048,
      kind: "video",
      createdAt: 3,
    };
    const message: ApiMessage = {
      id: "msg_video_1",
      sessionId: "sess_1",
      role: "user",
      text: "",
      attachments: [video],
      createdAt: 4,
    };
    expect(message.attachments?.[0]).toEqual(video);
    expect(JSON.stringify(message)).not.toContain("base64");
  });

  it("validates attachment id lists for old and new clients", () => {
    expect(attachmentIdsFromInput(undefined)).toEqual({ ok: true, ids: [] });
    expect(attachmentIdsFromInput([])).toEqual({ ok: true, ids: [] });
    expect(attachmentIdsFromInput(["att_1", "att_2"])).toEqual({
      ok: true,
      ids: ["att_1", "att_2"],
    });
    expect(attachmentIdsFromInput("att_1").ok).toBe(false);
    expect(attachmentIdsFromInput([""]).ok).toBe(false);
    expect(attachmentIdsFromInput(["att_1", "att_1"]).ok).toBe(false);
    expect(
      attachmentIdsFromInput(
        Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => `att_${index}`),
      ).ok,
    ).toBe(false);
  });

  it("validates optional attachment reuse message ids", () => {
    expect(reuseAttachmentMessageIdFromInput(undefined)).toEqual({ ok: true });
    expect(reuseAttachmentMessageIdFromInput(null)).toEqual({ ok: true });
    expect(reuseAttachmentMessageIdFromInput("msg_1")).toEqual({ ok: true, id: "msg_1" });
    expect(reuseAttachmentMessageIdFromInput("").ok).toBe(false);
    expect(reuseAttachmentMessageIdFromInput("   ").ok).toBe(false);
    expect(reuseAttachmentMessageIdFromInput("x".repeat(129)).ok).toBe(false);
    expect(reuseAttachmentMessageIdFromInput(42).ok).toBe(false);
  });
});
