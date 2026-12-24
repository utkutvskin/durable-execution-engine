import { z } from "zod";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type Route } from "./route.ts";

const MAX_CODEC_PAYLOADS = 1000;

const codecPayloadsSchema = z
  .object({ payloads: z.array(z.unknown()).max(MAX_CODEC_PAYLOADS) })
  .meta({ id: "CodecPayloads" });

/**
 * The payload codec endpoints: decode and encode.
 */
export function createCodecRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/codec/decode",
      operationId: "decodePayloads",
      summary:
        "Decode stored payloads with the server's payload codec. The UI and CLI show payloads only through this endpoint.",
      scope: "read",
      body: codecPayloadsSchema,
      responses: {
        200: { description: "The decoded payloads, in order.", schema: codecPayloadsSchema },
        ...commonErrors,
        422: errorResponse(
          "A payload is encoded with a key the server does not have, or was changed.",
        ),
      },
      async handle(request) {
        const payloads = await service.decodePayloads(request.parsedBody.payloads);
        return { status: 200, body: { payloads } };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/codec/encode",
      operationId: "encodePayloads",
      summary: "Encode payloads with the server's payload codec.",
      scope: "read",
      body: codecPayloadsSchema,
      responses: {
        200: { description: "The encoded payloads, in order.", schema: codecPayloadsSchema },
        ...commonErrors,
      },
      async handle(request) {
        const payloads = await service.encodePayloads(request.parsedBody.payloads);
        return { status: 200, body: { payloads } };
      },
    }),
  ];
}
