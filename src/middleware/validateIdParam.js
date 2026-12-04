// Route ids must be plain positive integers that fit an INT column
module.exports = function validateIdParam(req, res, next, value) {
  if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647) {
    return res.status(400).json({ error: 'INVALID_ID' })
  }
  next()
}