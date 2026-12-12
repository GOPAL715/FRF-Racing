const h = require('../../../../_lib/handler');
module.exports = (req, res) => (req.method === 'PATCH' ? h.handlePatchProfile(req, res) : h.handleGetProfile(req, res));
