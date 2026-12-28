/** `npm run serve`. One organisation, or several (TENANCY=multi). Only what the chosen one needs is loaded. */
import { tenancy } from "../src/config";
import { AppError } from "../src/errors";

try {
  if (tenancy() === "multi") await import("./multi");
  else await import("./single");
} catch (err) {
  if (!(err instanceof AppError)) throw err;
  console.error(err.message);
  process.exit(1);
}
