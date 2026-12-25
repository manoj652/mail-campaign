// An error whose message is meant for the person using the app. Every other error is logged in full
// and shown as "Something went wrong", so messages from other services never reach a browser.
export class AppError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    Object.assign(this, extra);
  }
}
export const fail = (status, message, extra) => new AppError(status, message, extra);
