const express = require("express");
const router = express.Router();
const {
  getDailyReport,
  getMaturedReceivedTotals,
  getMaturedReceivedRecords,
} = require("../controllers/reportController");
const { authenticateToken, isAuthenticated, isAdmin } = require("../middleware/auth");

router.get("/daily", authenticateToken, isAuthenticated, getDailyReport);
router.get("/matured-received/totals", authenticateToken, isAdmin, getMaturedReceivedTotals);
router.get("/matured-received/records", authenticateToken, isAdmin, getMaturedReceivedRecords);

module.exports = router;
