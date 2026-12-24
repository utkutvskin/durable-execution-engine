import { ApiError, type ApiClient } from "./api.js";
import { h } from "./dom.js";
import { formatJson } from "./format.js";

/**
 * Asks the person to confirm an action that cannot be undone.
 */
export function confirmAction(question: string): boolean {
  return window.confirm(question);
}

/**
 * What a form of the run page acts on: the run, and where it reports.
 */
export interface RunFormContext {
  readonly api: ApiClient;
  readonly runId: string;
  readonly message: HTMLElement;
  readonly onError: (error: unknown) => void;
}

/**
 * A form that only works while the run is open.
 */
export interface RunForm {
  readonly element: HTMLElement;
  setOpen(open: boolean): void;
}

/**
 * The form that sends a signal with an optional json payload.
 */
export function createSignalForm(context: RunFormContext): RunForm {
  const { api, runId, message, onError } = context;
  const signalName = h("input", {
    testId: "signal-name",
    type: "text",
    name: "signal",
    placeholder: "signal name",
  });
  const signalPayload = h("textarea", {
    testId: "signal-payload",
    name: "payload",
    rows: 2,
    placeholder: "payload (json, optional)",
  });
  const signalButton = h("button", { testId: "signal-send", type: "submit" }, "send signal");

  async function sendSignal(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const name = signalName.value.trim();
    if (name === "") {
      message.textContent = "a signal needs a name";
      return;
    }
    let payload: unknown;
    if (signalPayload.value.trim() !== "") {
      try {
        payload = JSON.parse(signalPayload.value) as unknown;
      } catch {
        message.textContent = "the payload is not valid json";
        return;
      }
    }
    try {
      await api.signalRun(runId, name, payload);
      message.textContent = `signal ${name} sent`;
      signalName.value = "";
      signalPayload.value = "";
    } catch (error) {
      onError(error);
    }
  }

  return {
    element: h(
      "form",
      { testId: "signal-form", onSubmit: (event) => void sendSignal(event) },
      signalName,
      signalPayload,
      signalButton,
    ),
    setOpen: (open) => {
      signalButton.disabled = !open;
    },
  };
}

/**
 * The form that sends an update or answers a query, and the result it got.
 * Queries also work on a closed run.
 */
export function createInteractionForm(
  context: RunFormContext,
): RunForm & { readonly result: HTMLElement } {
  const { api, runId, message, onError } = context;
  const interactionName = h("input", {
    testId: "interaction-name",
    type: "text",
    name: "interaction",
    placeholder: "update or query name",
  });
  const interactionArgument = h("textarea", {
    testId: "interaction-argument",
    name: "argument",
    rows: 2,
    placeholder: "argument (json, optional)",
  });
  const updateButton = h("button", { testId: "update-send", type: "submit" }, "send update");
  const queryButton = h(
    "button",
    { testId: "query-send", type: "button", onClick: () => void runQuery() },
    "run query",
  );
  const interactionResult = h("pre", { testId: "interaction-result" });

  function readInteraction(): { name: string; argument: unknown } | undefined {
    const name = interactionName.value.trim();
    if (name === "") {
      message.textContent = "an update or a query needs a name";
      return undefined;
    }
    if (interactionArgument.value.trim() === "") {
      return { name, argument: undefined };
    }
    try {
      return { name, argument: JSON.parse(interactionArgument.value) as unknown };
    } catch {
      message.textContent = "the argument is not valid json";
      return undefined;
    }
  }

  async function sendUpdate(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const interaction = readInteraction();
    if (interaction === undefined) {
      return;
    }
    interactionResult.textContent = "";
    message.textContent = `update ${interaction.name} sent, waiting for its result`;
    try {
      const answer = await api.updateRun(runId, interaction.name, interaction.argument);
      if (answer.status === "completed") {
        interactionResult.textContent = formatJson(answer.result ?? null);
        message.textContent = `update ${interaction.name} completed`;
      } else if (answer.status === "failed") {
        message.textContent = `update ${interaction.name} failed: ${answer.error?.message ?? ""}`;
      } else {
        message.textContent = `update ${interaction.name} was accepted but has not finished yet`;
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        message.textContent = error.message;
        return;
      }
      onError(error);
    }
  }

  async function runQuery(): Promise<void> {
    const interaction = readInteraction();
    if (interaction === undefined) {
      return;
    }
    try {
      const result = await api.queryRun(runId, interaction.name, interaction.argument);
      interactionResult.textContent = formatJson(result ?? null);
      message.textContent = `query ${interaction.name} answered`;
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) {
        message.textContent = error.message;
        return;
      }
      onError(error);
    }
  }

  return {
    element: h(
      "form",
      { testId: "interaction-form", onSubmit: (event) => void sendUpdate(event) },
      interactionName,
      interactionArgument,
      updateButton,
      queryButton,
    ),
    result: interactionResult,
    setOpen: (open) => {
      updateButton.disabled = !open;
    },
  };
}

/**
 * The form that resets or forks the run at a point of its history. `load`
 * fetches the points.
 */
export function createResetForm(context: RunFormContext): {
  readonly element: HTMLElement;
  load(): Promise<void>;
} {
  const { api, runId, message, onError } = context;
  const resetPoints = h("select", { testId: "reset-point", name: "reset-point" });
  const forkType = h("input", {
    testId: "fork-type",
    type: "text",
    name: "fork-type",
    placeholder: "workflow type of the fork (optional)",
  });
  const resetButton = h(
    "button",
    { testId: "reset-button", type: "button", onClick: () => void copyRun("reset") },
    "reset to here",
  );
  const forkButton = h(
    "button",
    { testId: "fork-button", type: "button", onClick: () => void copyRun("fork") },
    "fork from here",
  );

  async function load(): Promise<void> {
    try {
      const points = await api.listResetPoints(runId);
      resetPoints.replaceChildren(
        ...points.map((point) =>
          h(
            "option",
            { attributes: { value: String(point.sequence) } },
            point.step === undefined
              ? `after event ${String(point.sequence)} (${point.eventType})`
              : `after event ${String(point.sequence)}: step ${String(point.step)} ${point.stepType ?? ""} runs again`,
          ),
        ),
      );
      resetButton.disabled = points.length === 0;
      forkButton.disabled = points.length === 0;
    } catch (error) {
      resetButton.disabled = true;
      forkButton.disabled = true;
      onError(error);
    }
  }

  async function copyRun(kind: "reset" | "fork"): Promise<void> {
    const sequence = Number(resetPoints.value);
    if (!Number.isInteger(sequence) || sequence < 1) {
      message.textContent = "pick an event to cut the history after";
      return;
    }
    const point = { kind: "event", sequence } as const;
    if (
      kind === "reset" &&
      !confirmAction(
        `reset run ${runId} after event ${String(sequence)}? an open run is terminated.`,
      )
    ) {
      return;
    }
    try {
      const answer =
        kind === "reset"
          ? await api.resetRun(runId, point, "reset from the ui")
          : await api.forkRun(runId, point, forkType.value.trim());
      window.location.hash = `#/runs/${answer.runId}`;
    } catch (error) {
      onError(error);
    }
  }

  return {
    element: h(
      "div",
      { className: "reset-form", testId: "reset-form" },
      resetPoints,
      forkType,
      resetButton,
      forkButton,
    ),
    load,
  };
}
