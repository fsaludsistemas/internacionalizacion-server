const express = require('express');
const { getMobilityReport } = require('../controllers/mobilityController');

const router = express.Router();

router.get('/', getMobilityReport);

module.exports = router;
