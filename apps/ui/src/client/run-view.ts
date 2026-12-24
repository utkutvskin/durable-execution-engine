import { ApiError, type ApiClient, type RunDescription } from "./api.js";
import { h } from "./dom.js";
import {
  formatConcurrency,
  formatJson,
  formatOffset,
  formatPauses,
  formatTimestamp,
} from "./format.js";
import { buildTimeline, mergeEntries, type HistoryEntry, type TimelineItem } from "./timeline.js";
import { containsEncodedPayload, decodeForDisplay } from "./payloads.js";
import {
  confirmAction,
  createSignalForm,
  createInteractionForm,
  createResetForm,
} from "./run-forms.js";

const RECONNECT_MS = 1000;

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function viewer(testId: string, title: string, value: unknown): HTMLElement {
  return h(
    "section",
    { className: "viewer" },
    h("h3", {}, title),
    h("pre", { testId }, formatJson(value)),
  );
}

/**
 * Mounts the detail of one run: status, input, output and error viewers, the
 * event timeline kept live by the run stream, a signal form, a form that
 * sends an update or answers a query, and the cancel button. Returns a function that closes the stream.
 */
export function mountRunView(
  container: HTMLElement,
  api: ApiClient,
  runId: string,
  onError: (error: unknown) => void,
): () => void {
  const abort = new AbortController();
  let entries: readonly HistoryEntry[] = [];
  let description: RunDescription | undefined;

  const header = h("div", { testId: "run-header" });
  const live = h("span", { className: "live", testId: "live-indicator" }, "connecting");
  const viewers = h("div", { className: "viewers", testId: "viewers" });
  const timeline = h("ol", { className: "timeline", testId: "timeline" });
  const message = h("p", { className: "muted", testId: "action-message" });
  const formContext = { api, runId, message, onError };
  const signalForm = createSignalForm(formContext);
  const interactionForm = createInteractionForm(formContext);
  const resetForm = createResetForm(formContext);
  const cancelButton = h(
    "button",
    { testId: "cancel-button", type: "button", onClick: () => void cancel() },
    "cancel run",
  );
  const pauseButton = h(
    "button",
    { testId: "pause-button", type: "button", onClick: () => void togglePause() },
    "pause run",
  );

  function renderHeader(): void {
    if (description === undefined) {
      return;
    }
    const open = description.status === "RUNNING";
    const concurrency = open ? formatConcurrency(description.concurrency) : undefined;
    const paused = open ? formatPauses(description.paused) : undefined;
    header.replaceChildren(
      h("h2", {}, description.workflowType),
      h(
        "p",
        {},
        h(
          "span",
          { className: `badge badge-${description.status.toLowerCase()}`, testId: "run-status" },
          description.status,
        ),
        ` run ${description.runId} started ${formatTimestamp(description.startedAt)}`,
        description.closedAt === null ? "" : `, closed ${formatTimestamp(description.closedAt)}`,
      ),
      ...(concurrency === undefined
        ? []
        : [
            h(
              "p",
              {
                className:
                  description.concurrency?.waitingForSlot === true ? "hint waiting" : "hint",
                testId: "concurrency-hint",
              },
              concurrency,
            ),
          ]),
      ...(paused === undefined
        ? []
        : [h("p", { className: "hint waiting", testId: "pause-hint" }, paused)]),
    );
    void showPayloads(description);
    cancelButton.disabled = !open;
    pauseButton.disabled = !open;
    pauseButton.textContent = ownPause() ? "resume run" : "pause run";
    signalForm.setOpen(open);
    interactionForm.setOpen(open);
  }

  async function showPayloads(shown: RunDescription): Promise<void> {
    const [input, result] = await decodeForDisplay(api, [shown.input, shown.result]);
    if (description !== shown) {
      return;
    }
    viewers.replaceChildren(
      viewer("input-viewer", "input", input),
      viewer("output-viewer", "output", result),
      viewer("error-viewer", "error", shown.error),
    );
  }

  async function showDetail(detail: HTMLElement, event: unknown): Promise<void> {
    const [decoded] = await decodeForDisplay(api, [event]);
    detail.textContent = formatJson(decoded);
  }

  function renderItem(item: TimelineItem): HTMLElement {
    const encoded = containsEncodedPayload(item.event);
    const detail = h(
      "pre",
      { className: "detail", testId: "timeline-detail" },
      encoded ? "decoding" : formatJson(item.event),
    );
    detail.hidden = true;
    let decoding: Promise<void> | undefined;
    return h(
      "li",
      {
        className: `timeline-item tone-${item.tone}`,
        testId: "timeline-item",
        attributes: { "data-type": item.type, "data-seq": String(item.sequenceNumber) },
        onClick: () => {
          detail.hidden = !detail.hidden;
          if (encoded && !detail.hidden) {
            decoding ??= showDetail(detail, item.event);
          }
        },
      },
      h("span", { className: "seq" }, String(item.sequenceNumber)),
      h("span", { className: "label" }, item.label),
      h("span", { className: "summary" }, item.summary),
      h("span", { className: "offset" }, formatOffset(item.offsetMs)),
      detail,
    );
  }

  function renderTimeline(): void {
    timeline.replaceChildren(...buildTimeline(entries).map(renderItem));
  }

  async function refreshDescription(): Promise<void> {
    try {
      description = await api.describeRun(runId);
      renderHeader();
    } catch (error) {
      onError(error);
    }
  }

  function ownPause(): boolean {
    return description?.paused?.some((pause) => pause.scope === "run") === true;
  }

  async function togglePause(): Promise<void> {
    const resuming = ownPause();
    try {
      if (resuming) {
        await api.resume({ scope: "run", runId });
      } else {
        await api.pause({ scope: "run", runId }, "paused from the ui");
      }
      message.textContent = resuming ? "run resumed" : "run paused";
      await refreshDescription();
    } catch (error) {
      onError(error);
    }
  }

  async function cancel(): Promise<void> {
    if (!confirmAction(`cancel run ${runId}? the workflow will run its compensations.`)) {
      return;
    }
    try {
      await api.cancelRun(runId, "cancelled from the ui");
      message.textContent = "cancellation requested";
    } catch (error) {
      onError(error);
    }
  }

  async function follow(): Promise<void> {
    let after = 0;
    while (!isAborted(abort.signal)) {
      try {
        live.textContent = "live";
        const result = await api.streamRun(
          runId,
          after,
          (slice) => {
            entries = mergeEntries(entries, slice.events);
            after = Math.max(after, entries.at(-1)?.sequenceNumber ?? 0);
            renderTimeline();
            if (description?.status !== slice.status || slice.closed) {
              void refreshDescription();
            }
          },
          abort.signal,
        );
        after = Math.max(after, result.lastSequence);
        if (result.ended) {
          live.textContent = "closed";
          await refreshDescription();
          return;
        }
      } catch (error) {
        if (isAborted(abort.signal)) {
          return;
        }
        if (error instanceof ApiError && error.status !== 429) {
          onError(error);
          return;
        }
        live.textContent = "reconnecting";
      }
      await new Promise<void>((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
  }

  container.replaceChildren(
    h("p", {}, h("a", { href: "#/" }, "all runs")),
    header,
    h("p", {}, "stream: ", live),
    viewers,
    h(
      "section",
      { className: "actions" },
      signalForm.element,
      interactionForm.element,
      interactionForm.result,
      pauseButton,
      cancelButton,
      resetForm.element,
      message,
    ),
    h("h3", {}, "Event history"),
    timeline,
  );
  void refreshDescription();
  void resetForm.load();
  void follow();
  return () => {
    abort.abort();
  };
}
