import { Context } from "hono";
import z from "zod";
import { ActivateError, LicenseService } from "../application/license-service";
import { TokenService } from "../application/token-service";
import { getErrorFields, type WideEventEnv } from "./wide-event";

const activateRequestSchema = z.object({
  licenseKey: z.string(),
  productId: z.string(),
  deviceId: z.uuid(),
});

type ActivateHandlerError =
  | ActivateError
  | { kind: "InvalidRequest" }
  | { kind: "UnsupportedMediaType" };

function errorResponse(c: Context, error: ActivateHandlerError): Response {
  switch (error.kind) {
    case "InvalidRequest":
      return c.json({ error: error.kind }, 400);
    case "UnsupportedMediaType":
      return c.json({ error: error.kind }, 415);
    case "LicenseNotFound":
      return c.json({ error: error.kind }, 404);
    case "LicenseRefunded":
    case "LicenseDisputed":
    case "SeatLimitReached":
      return c.json({ error: error.kind }, 403);
    case "UpstreamUnavailable":
      return c.json({ error: error.kind }, 503);
  }
}

export function newLicenseHandler(licenseService: LicenseService, tokenService: TokenService) {
  return {
    async activate<E extends WideEventEnv>(c: Context<E>) {
      const event = c.var.event;

      // Browsers let any website send text/plain, form, and multipart POSTs
      // without asking first. Accepting only application/json makes the browser
      // check our CORS allowlist via a preflight before it sends the request.
      if (!c.req.header("content-type")?.startsWith("application/json")) {
        event.outcome = "UnsupportedMediaType";
        return errorResponse(c, { kind: "UnsupportedMediaType" });
      }

      // the body may not be valid json
      const body: unknown = await c.req.json().catch(() => undefined);
      const parsed = activateRequestSchema.safeParse(body);
      if (!parsed.success) {
        event.outcome = "InvalidRequest";
        return errorResponse(c, { kind: "InvalidRequest" });
      }

      event.productId = parsed.data.productId;
      event.deviceId = parsed.data.deviceId;

      const result = await licenseService.activate(parsed.data);
      if (!result.ok) {
        event.outcome = result.error.kind;

        if (result.error.kind === "UpstreamUnavailable") {
          event.error = getErrorFields(result.error.cause);
        }

        return errorResponse(c, result.error);
      }

      event.outcome = "LicenseActivated";
      event.seat = result.value.seat;

      return c.json({ token: result.value.token }, 200);
    },

    async getPublicKeys(c: Context) {
      c.header("Cache-Control", "public, max-age=300");

      const keys = tokenService.getPublicKeys();

      return c.json({ keys });
    },
  };
}

export type LicenseHandler = ReturnType<typeof newLicenseHandler>;
