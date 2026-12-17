// free signals: https://194-242-56-10.sslip.io/m/gh
"use client";

import { useEffect, useRef, useState } from "react";

type State = "idle" | "copied" | "failed";

const STATUS_RESET_MS = 4000;

/** Copies with the clipboard API, or with a hidden textarea when the browser refuses it. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(area);
    }
  }
}

const VISIBLE_LABEL = { idle: "COPY", copied: "COPIED", failed: "COPY FAILED" } as const;
const SPOKEN_STATUS = { idle: "", copied: "Copied all the docs to the clipboard.", failed: "Copying failed. Open /index.md and copy the text from there." } as const;

export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<State>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function onClick() {
    const ok = await copyText(text);
    setState(ok ? "copied" : "failed");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), STATUS_RESET_MS);
  }

  return (
    <>
      <button type="button" className="copy-button" onClick={onClick}>
        {VISIBLE_LABEL[state]}
        <span className="sr-only"> all the docs</span>
      </button>
      <span role="status" className="sr-only">{SPOKEN_STATUS[state]}</span>
    </>
  );
}
