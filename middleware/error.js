class AppError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

function notFoundHandler(req, res) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

function errorHandler(err, req, res, _next) {
  if (err?.code === 11000) {
    const key = Object.keys(err.keyPattern || err.keyValue || {})[0] || '';
    const fieldHint = key.includes('email')
      ? 'email'
      : key.includes('mobile')
        ? 'mobile number'
        : key || 'value';
    return res.status(409).json({
      error: `Duplicate ${fieldHint}: an account with this ${fieldHint} already exists.`
    });
  }

  const status = err.statusCode || 500;
  if (status >= 500 && process.env.NODE_ENV !== 'test') {
    console.error('[Error]', err);
  }
  res.status(status).json({
    error: err.message || 'Internal server error',
    ...(err.details ? { details: err.details } : {})
  });
}

module.exports = {
  AppError,
  notFoundHandler,
  errorHandler
};
