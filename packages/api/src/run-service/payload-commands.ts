import { identityPayloadCodec, type PayloadCodec } from "@dee/core";
import { isEncodedPayload, maskSensitiveFields } from "@dee/core/internal";
import type { RunService, RunServiceOptions } from "./contract.ts";

function decodeNested(codec: PayloadCodec, value: unknown): unknown {
  const decoded = codec.decode(value);
  if (Array.isArray(decoded)) {
    return decoded.map((entry) => decodeNested(codec, entry));
  }
  if (decoded !== null && typeof decoded === "object" && !isEncodedPayload(decoded)) {
    return Object.fromEntries(
      Object.entries(decoded).map(([key, entry]) => [key, decodeNested(codec, entry)]),
    );
  }
  return decoded;
}

/**
 * Encoding payloads for the store and decoding them for people, masked.
 */
export function createPayloadCommands(
  options: RunServiceOptions,
): Pick<RunService, "decodePayloads" | "encodePayloads"> {
  const payloadCodec = options.payloadCodec ?? identityPayloadCodec;

  return {
    decodePayloads(payloads) {
      const maskFields = options.maskFields ?? [];
      return Promise.resolve(
        payloads.map((payload) =>
          maskSensitiveFields(decodeNested(payloadCodec, payload), maskFields),
        ),
      );
    },

    encodePayloads(payloads) {
      return Promise.resolve(payloads.map((payload) => payloadCodec.encode(payload)));
    },
  };
}
