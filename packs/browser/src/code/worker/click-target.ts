import type { ElementHandle } from "puppeteer-core";
import { ToolError } from "../errors";

const PUPPETEER_NO_BOX_MESSAGE = "Node is either not clickable or not an Element";

interface ClickInspection {
  why: string | null;
  boxless: boolean;
  control: "checkbox" | "radio" | null;
  visibleLabelIndex: number;
}

async function inspectClickTarget(handle: ElementHandle): Promise<ClickInspection> {
  return (await handle
    .evaluate(el => {
      const describeHidden = (node: Element, lookLikeAPerson: boolean): { why: string; boxless: boolean } | null => {
        if (!node.isConnected) return { why: "it is no longer in the page", boxless: true };
        const style = globalThis.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const size = `${Math.round(rect.width)}x${Math.round(rect.height)} px`;
        if (style.display === "none") return { why: "display:none", boxless: true };
        if (style.visibility === "hidden") return { why: "visibility:hidden", boxless: true };
        if (rect.width < 1 || rect.height < 1) return { why: `zero size, ${size}`, boxless: true };
        if (!lookLikeAPerson) return null;
        if (rect.width <= 1 || rect.height <= 1) return { why: `drawn at ${size}`, boxless: false };
        if (Number(style.opacity) === 0) return { why: "opacity:0", boxless: false };
        return null;
      };
      const control = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el.type : null;
      const hidden = describeHidden(el, control !== null);
      const visibleLabelIndex =
        control && hidden ? Array.from((el as HTMLInputElement).labels ?? []).findIndex(label => describeHidden(label, false) === null) : -1;
      return { why: hidden?.why ?? null, boxless: hidden?.boxless ?? false, control, visibleLabelIndex };
    })
    .catch(() => ({ why: "it is no longer in the page", boxless: true, control: null, visibleLabelIndex: -1 }))) as ClickInspection;
}

function noBoxError(action: string, inspection: ClickInspection): ToolError {
  if (inspection.control) {
    return new ToolError(
      `${action}: this ${inspection.control} has no box to click (${inspection.why}) and no visible <label> to click instead; the page draws its own control in its place. ` +
        'Click the element the page shows for it, or set it in the page: tab.evaluate(() => document.querySelector("<its selector>").click()).',
    );
  }
  return new ToolError(`${action}: the element has no box to click (${inspection.why}). Wait for it to show, or click the element the page shows in its place.`);
}

async function hiddenControlStandIn(handle: ElementHandle, action: string): Promise<ElementHandle | ToolError | null> {
  const inspection = await inspectClickTarget(handle);
  if (!inspection.control || inspection.why === null) return null;
  if (inspection.visibleLabelIndex < 0) return inspection.boxless ? noBoxError(action, inspection) : null;
  const found = await handle.evaluateHandle((el, index) => (el as HTMLInputElement).labels?.[index] ?? null, inspection.visibleLabelIndex);
  const label = found.asElement() as ElementHandle | null;
  if (!label) await found.dispose().catch(() => undefined);
  return label;
}

export async function clickLikeAPerson(handle: ElementHandle, action: string, click: () => Promise<unknown>): Promise<void> {
  const standIn = await hiddenControlStandIn(handle, action);
  if (standIn instanceof ToolError) throw standIn;
  if (standIn) {
    try {
      await standIn.click();
    } finally {
      await standIn.dispose().catch(() => undefined);
    }
    return;
  }
  try {
    await click();
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(PUPPETEER_NO_BOX_MESSAGE)) throw error;
    const inspection = await inspectClickTarget(handle);
    throw inspection.why === null ? error : noBoxError(action, inspection);
  }
}
