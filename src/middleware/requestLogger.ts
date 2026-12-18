import { Context, Next } from "hono";
import logger from "../lib/logger.ts";

const requestLogger = async (c: Context, next: Next) => {
  // Avoid logging query strings (search terms and tokens) or dynamic IDs.
  if (logger.isLevelEnabled("debug")) logger.debug({ method: c.req.method, route: c.req.routePath }, "Incoming request");
  await next();
};

export default requestLogger;
