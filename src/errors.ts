export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "validation_error", message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor() {
    super(401, "unauthorized", "Missing or invalid API key");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Product not found") {
    super(404, "not_found", message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, "conflict", message);
  }
}

export class PreconditionFailedError extends AppError {
  constructor(message = "Product was modified by someone else; re-fetch and retry") {
    super(412, "precondition_failed", message);
  }
}
