export class AppError extends Error {
  code: string; status: number; details?: unknown;
  constructor(code: string, message: string, status = 409, details?: unknown) {
    super(message); this.code = code; this.status = status; this.details = details;
  }
  toJSON() { return { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) }; }
}
export const notFound = (what: string) => new AppError("NOT_FOUND", `${what} not found`, 404);
