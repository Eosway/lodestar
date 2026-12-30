export function isAcceptedHttpReply(status, body) {
  return status >= 200 && status < 300 && !(body && typeof body === 'object' && (Object.hasOwn(body, 'error') || Object.hasOwn(body, 'code')))
}

export function protocolErrorCode(status, body) {
  if (status === 200) {
    return Number.isSafeInteger(body?.error) && body.error >= 11000 && body.error <= 11999 && typeof body.code === 'string' && body.code.length > 0
      ? body.code
      : undefined
  }
  return status >= 400 && typeof body?.error === 'string' && body.error.length > 0 ? body.error : undefined
}
