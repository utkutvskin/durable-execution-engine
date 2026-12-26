import { defineStep, type StepDefinition } from "@dee/core";
import type { Capture, PaymentGateway, Reservation, ReserveRequest } from "./gateway.ts";

/**
 * What the capture step needs.
 */
export interface CaptureInput {
  readonly reservationId: string;
  readonly amountCents: number;
}

/**
 * What the release step needs.
 */
export interface ReleaseInput {
  readonly reservationId: string;
}

/**
 * What the receipt step needs.
 */
export interface ReceiptInput {
  readonly orderId: string;
  readonly captureId: string;
}

/**
 * What the release step returns.
 */
export interface Released {
  readonly released: string;
}

/**
 * What the receipt step returns.
 */
export interface Receipt {
  readonly receiptId: string;
}

/**
 * Puts a hold on the card.
 */
export const reserveFunds = defineStep<ReserveRequest, Reservation>("payments.reserve");

/**
 * Turns the hold into a charge.
 */
export const captureFunds = defineStep<CaptureInput, Capture>("payments.capture");

/**
 * Lifts the hold.
 */
export const releaseFunds = defineStep<ReleaseInput, Released>("payments.release");

/**
 * Sends the receipt of a captured payment.
 */
export const sendReceipt = defineStep<ReceiptInput, Receipt>("payments.send-receipt");

/**
 * Gives the steps of the saga their handlers over `gateway`. Capture retries transient
 * failures with a short backoff and gives up at once on a declined card.
 */
export function createPaymentSteps(gateway: PaymentGateway): readonly StepDefinition<never>[] {
  const reserve = defineStep(reserveFunds, {
    handler: (input) => gateway.reserve(input),
  });
  const capture = defineStep(captureFunds, {
    retry: {
      initialIntervalMs: 100,
      backoffCoefficient: 2,
      maxAttempts: 4,
      nonRetryableErrorNames: ["CardDeclinedError"],
    },
    handler: (input) => gateway.capture(input.reservationId, input.amountCents),
  });
  const release = defineStep(releaseFunds, {
    handler: async (input) => {
      await gateway.release(input.reservationId);
      return { released: input.reservationId };
    },
  });
  const receipt = defineStep(sendReceipt, {
    handler: (input) => ({ receiptId: `rcpt-${input.orderId}` }),
  });
  return [reserve, capture, release, receipt];
}
