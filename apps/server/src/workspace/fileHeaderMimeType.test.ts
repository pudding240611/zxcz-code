import { describe, expect, it } from "vite-plus/test";

import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";

describe("fileHeaderMimeType", () => {
  it.each([
    ["#!/usr/bin/env /fixture/python/node", "text/javascript"],
    ["#!/usr/bin/env /fixture/python/node\r", "text/javascript"],
    ["#!/usr/bin/env -S LANGUAGE=python /fixture/python/node\r", "text/javascript"],
    ["#!/usr/bin/env -S LANGUAGE=python /fixture/python/node entry.js", "text/javascript"],
    ["#!/usr/bin/env -u python /fixture/bash/ruby", "text/x-ruby"],
    ["#!/usr/bin/env LANGUAGE=python", undefined],
    ["#!/usr/bin/env python3 -u", "text/x-python"],
    ["#!/bin/bash -l", "text/x-shellscript"],
  ])("uses only the interpreter in %s", (header, mime) => {
    expect(fileHeaderMimeType(new TextEncoder().encode(header + "\n"))).toBe(mime);
  });
});
