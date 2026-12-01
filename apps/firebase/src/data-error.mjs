/** An error the Dataset gateway and its callers answer with: the HTTP status and a stable code, never a message. */
export class LingxiDataError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
