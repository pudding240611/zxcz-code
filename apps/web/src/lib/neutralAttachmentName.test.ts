import { describe, expect, it } from "vite-plus/test";
import { neutralUploadAttachmentName } from "./neutralAttachmentName";

describe("neutralUploadAttachmentName", () => {
  it("neutralizes Chinese screenshot and camera roll image names using mime type", () => {
    expect(
      neutralUploadAttachmentName({
        kind: "image",
        mimeType: "image/png",
        originalName: "截屏2026-12-30 上午10.05.23.png",
        index: 1,
      }),
    ).toBe("image-01.png");

    expect(
      neutralUploadAttachmentName({
        kind: "image",
        mimeType: "image/jpeg",
        originalName: "IMG_4821.HEIC",
        index: 2,
      }),
    ).toBe("image-02.jpg");

    expect(
      neutralUploadAttachmentName({
        kind: "image",
        mimeType: "image/webp",
        originalName: "secret-photo.WEBP",
        index: 10,
      }),
    ).toBe("image-10.webp");
  });

  it("neutralizes file names while keeping only safe lowercase ASCII extensions", () => {
    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/pdf",
        originalName: "个人简历 (最终版).PDF",
        index: 1,
      }),
    ).toBe("file-01.pdf");

    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/octet-stream",
        originalName: "secret_notes",
        index: 2,
      }),
    ).toBe("file-02");

    expect(
      neutralUploadAttachmentName({
        kind: "file",
        mimeType: "application/octet-stream",
        originalName: "weird.中文",
        index: 3,
      }),
    ).toBe("file-03");
  });
});
