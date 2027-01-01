import { describe, expect, it } from "vitest";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_ATTACHMENT_BYTES,
} from "@tinybots/protocol";
import {
  VIDEO_ACCEPT,
  attachmentKindForFile,
  attachmentProblem,
  inferredMimeForFile,
} from "../src/lib/attachments";

describe("web attachment helpers", () => {
  it("infers video and image MIME types when File.type is empty", () => {
    expect(inferredMimeForFile({ name: "clip.mov", type: "" })).toBe("video/quicktime");
    expect(inferredMimeForFile({ name: "clip.mp4", type: "" })).toBe("video/mp4");
    expect(inferredMimeForFile({ name: "clip.m4v", type: "" })).toBe("video/x-m4v");
    expect(inferredMimeForFile({ name: "clip.webm", type: "" })).toBe("video/webm");
    expect(inferredMimeForFile({ name: "clip.3gp", type: "" })).toBe("video/3gpp");
    expect(inferredMimeForFile({ name: "photo.jpg", type: "image/jpg" })).toBe("image/jpeg");
    expect(inferredMimeForFile({ name: "clip.mp4", type: "video/mp4; codecs=avc1" })).toBe(
      "video/mp4",
    );
    expect(inferredMimeForFile({ name: "archive.bin", type: "" })).toBe(
      "application/octet-stream",
    );
  });

  it("classifies images, videos (including unsupported video extensions), and files", () => {
    expect(attachmentKindForFile({ name: "photo.png", type: "image/png" })).toBe("image");
    expect(attachmentKindForFile({ name: "clip.mp4", type: "video/mp4" })).toBe("video");
    expect(attachmentKindForFile({ name: "clip.mov", type: "" })).toBe("video");
    expect(attachmentKindForFile({ name: "clip.avi", type: "video/x-msvideo" })).toBe("video");
    expect(attachmentKindForFile({ name: "clip.mkv", type: "" })).toBe("video");
    expect(attachmentKindForFile({ name: "notes.txt", type: "text/plain" })).toBe("file");
    expect(attachmentKindForFile({ name: "report.pdf", type: "application/pdf" })).toBe("file");
  });

  it("accepts allowed videos and rejects unsupported or oversized videos", () => {
    const empty = { count: 0, bytes: 0 };
    expect(attachmentProblem({ name: "clip.mp4", type: "video/mp4", size: 1024 }, empty)).toBeNull();
    expect(attachmentProblem({ name: "clip.mov", type: "", size: 1024 }, empty)).toBeNull();
    expect(attachmentProblem({ name: "clip.webm", type: "video/webm", size: 1024 }, empty)).toBeNull();
    expect(attachmentProblem({ name: "clip.m4v", type: "", size: 1024 }, empty)).toBeNull();
    expect(attachmentProblem({ name: "clip.3gp", type: "", size: 1024 }, empty)).toBeNull();

    expect(
      attachmentProblem({ name: "clip.avi", type: "video/x-msvideo", size: 1024 }, empty),
    ).toBe("Only MP4, MOV, WebM, M4V and 3GP videos are accepted.");
    expect(attachmentProblem({ name: "clip.mkv", type: "", size: 1024 }, empty)).toBe(
      "Only MP4, MOV, WebM, M4V and 3GP videos are accepted.",
    );

    expect(
      attachmentProblem(
        { name: "huge.mp4", type: "video/mp4", size: MAX_ATTACHMENT_BYTES + 1 },
        empty,
      ),
    ).toBe('"huge.mp4" is larger than 6 MiB.');
    expect(
      attachmentProblem(
        { name: "clip.mp4", type: "video/mp4", size: 1024 },
        { count: 1, bytes: MAX_ATTACHMENTS_TOTAL_BYTES },
      ),
    ).toBe("Attachments for one message cannot exceed 24 MiB in total.");
    expect(
      attachmentProblem(
        { name: "clip.mp4", type: "video/mp4", size: 1024 },
        { count: MAX_ATTACHMENTS_PER_MESSAGE, bytes: 100 },
      ),
    ).toBe(`You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files to one message.`);
    expect(attachmentProblem({ name: "empty.mp4", type: "video/mp4", size: 0 }, empty)).toBe(
      '"empty.mp4" is empty.',
    );

    expect(VIDEO_ACCEPT).toContain("video/mp4");
    expect(VIDEO_ACCEPT).toContain("video/quicktime");
    expect(VIDEO_ACCEPT).toContain(".mov");
  });
});
