const PayoutTransaction = require('../models/PayoutTransaction');
const PayoutName = require('../models/PayoutName');
const PayoutNameLog = require('../models/PayoutNameLog');
const PaymentRecord = require('../models/PaymentRecord');
const User = require('../models/User');
const Notification = require('../models/Notification');
const telegramService = require('../services/telegramService');
// Note: PaymentMethod is referenced, but we might just log the ID.

const getAdmins = async (req, res) => {
  try {
    const admins = await User.find({ role: 'admin' }).select('firstName lastName email');
    res.status(200).json({ success: true, data: admins });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getClientsByAdmin = async (req, res) => {
  try {
    const { adminId } = req.params;
    let filter = { role: 'client' };
    if (adminId && adminId !== 'all') {
      filter.createdBy = adminId;
    }
    const clients = await User.find(filter).select('profile email feePercentage usdBuyPrice usdSellPrice paymentMethods');
    res.status(200).json({ success: true, data: clients });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getClientMaturedNames = async (req, res) => {
  try {
    const { clientId } = req.params;
    const names = await PayoutName.find({
      allocatedTo: clientId,
      paymentStatus: 'matured'
    });
    res.status(200).json({ success: true, data: names });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getAdminMaturedStats = async (req, res) => {
  try {
    const { adminId } = req.params;
    let clientIds = [];
    
    if (adminId && adminId !== 'all') {
      const clients = await User.find({ role: 'client', createdBy: adminId }).select('_id');
      clientIds = clients.map(c => c._id);
    }
    
    const matchStage = { paymentStatus: 'matured' };
    if (adminId && adminId !== 'all') {
      matchStage.allocatedTo = { $in: clientIds };
    } else {
      // If all, just match any matured name allocated to a client
      matchStage.allocatedTo = { $ne: null };
    }

    const stats = await PayoutName.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: null,
          totalCount: { $sum: 1 },
          totalAmount: { $sum: "$amount" }
        }
      }
    ]);

    res.status(200).json({
      success: true,
      data: stats[0] || { totalCount: 0, totalAmount: 0 }
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const executeBatchPayout = async (req, res) => {
  try {
    const adminId = req.user.id;
    const {
      clientId,
      payoutNameIds,
      payoutCurrency, // 'USD' or 'KES'
      paymentMethodId,
      referenceId
    } = req.body;

    if (!payoutNameIds || payoutNameIds.length === 0) {
      return res.status(400).json({ message: "No payout names selected." });
    }

    const client = await User.findById(clientId);
    if (!client) {
      return res.status(404).json({ message: "Client not found." });
    }

    // Verify all names belong to client and are matured
    const names = await PayoutName.find({
      _id: { $in: payoutNameIds },
      allocatedTo: clientId,
      paymentStatus: 'matured'
    });

    if (names.length !== payoutNameIds.length) {
      return res.status(400).json({ message: "Some selected names are invalid, already paid, or not matured." });
    }

    let grossAmountUSD = 0;
    names.forEach(n => {
      grossAmountUSD += (n.amount || 0);
    });

    const feePercentage = client.feePercentage || 0;
    const feeAmountUSD = (grossAmountUSD * feePercentage) / 100;
    const netAmountUSD = grossAmountUSD - feeAmountUSD;

    const usdBuyPrice = client.usdBuyPrice || 1;
    const usdSellPrice = client.usdSellPrice || 1;

    let finalPayoutAmount = 0;
    let spreadProfitUSD = 0;

    if (payoutCurrency === 'KES') {
      finalPayoutAmount = netAmountUSD * usdBuyPrice;
      // Spread profit isn't strictly defined for KES payout unless they use a different market rate. We keep it 0 or minimal.
    } else if (payoutCurrency === 'USD') {
      // (Net USD * usdBuyPrice) / usdSellPrice
      finalPayoutAmount = (netAmountUSD * usdBuyPrice) / usdSellPrice;
      spreadProfitUSD = netAmountUSD - finalPayoutAmount; // Because finalPayoutAmount is in USD
    } else {
      return res.status(400).json({ message: "Invalid payout currency. Must be USD or KES." });
    }

    const totalProfitUSD = feeAmountUSD + spreadProfitUSD;

    // Create Transaction
    const payoutItems = names.map(n => ({
      payoutName: n._id,
      name: n.name,
      accountNumber: n.accountNumber,
      amountUSD: n.amount || 0,
      paymentReceivedDate: n.paymentReceivedDate || null,
      maturityDate: n.maturityDate || null,
    }));

    const transaction = await PayoutTransaction.create({
      clientId,
      adminId,
      payoutNames: payoutNameIds,
      payoutItems,
      grossAmountUSD,
      feePercentage,
      feeAmountUSD,
      netAmountUSD,
      payoutCurrency,
      exchangeRateBuy: usdBuyPrice,
      exchangeRateSell: usdSellPrice,
      finalPayoutAmount,
      spreadProfitUSD,
      totalProfitUSD,
      paymentMethodId,
      referenceId,
      status: 'completed'
    });

    // Update PayoutNames status to paid and reset amount
    await PayoutName.updateMany(
      { _id: { $in: payoutNameIds } },
      { $set: { paymentStatus: 'paid', amount: 0, maturityDate: null, paymentReceivedDate: null } }
    );

    // Update corresponding PaymentRecords
    try {
      await PaymentRecord.updateMany(
        { payoutName: { $in: payoutNameIds }, isReversed: false, paymentStatus: { $ne: 'paid' } },
        { $set: { paymentStatus: 'paid', payoutTransactionId: transaction._id } }
      );
    } catch (prErr) {
      console.error('Error updating PaymentRecord status to paid:', prErr);
    }

    // Create activity logs for paid names
    try {
      const paidLogs = names.map(n => ({
        payoutName: n._id,
        action: 'paid',
        amount: n.amount || 0,
        paymentStatus: 'paid',
        paymentDate: n.paymentReceivedDate || null,
        maturityDate: n.maturityDate || null,
        narration: referenceId ? `Batch payout completed (Ref: ${referenceId})` : 'Batch payout completed',
        performedBy: adminId,
        performedByRole: 'admin',
        timestamp: new Date()
      }));
      await PayoutNameLog.insertMany(paidLogs);
    } catch (logErr) {
      console.error('Error logging batch payout completion:', logErr);
    }
    
    // Update Client Accumulators
    await User.findByIdAndUpdate(clientId, {
      $inc: {
        totalPaidUSD: grossAmountUSD,
        totalFeesUSD: feeAmountUSD,
        totalProfitUSD: totalProfitUSD
      }
    });
    
    // Notify the client
    await Notification.create({
      recipient: clientId,
      type: 'payout',
      title: 'Payout Processed',
      message: `A batch payout of $${grossAmountUSD.toFixed(2)} was successfully processed.`,
      link: '/client/payouts'
    });

    const batchTeleMsg = telegramService.formatNotification({
      icon: "💸",
      title: "Batch Payout Processed",
      message: `A batch payout of <b>$${grossAmountUSD.toFixed(2)}</b> has been processed successfully.`,
      details: [
        { label: "Gross Amount", value: `$${grossAmountUSD.toFixed(2)}` },
        { label: "Fee Deducted", value: `$${feeAmountUSD.toFixed(2)}` },
        { label: "Net Payout", value: `$${netAmountUSD.toFixed(2)}` },
      ]
    });
    telegramService.sendToUser(clientId, batchTeleMsg).catch(() => {});

    res.status(200).json({
      success: true,
      message: "Batch payout executed successfully",
      data: transaction
    });

  } catch (error) {
    console.error("Payout error:", error);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getAllTransactions = async (req, res) => {
  try {
    const { adminId, clientId, startDate, endDate, search, sortBy = 'date_desc' } = req.query;
    const isPaginated = req.query.page !== undefined;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = req.query.limit === 'all' ? 0 : parseInt(req.query.limit, 10) || (isPaginated ? 25 : 100);

    const filter = {};
    if (adminId && adminId !== 'all') {
      filter.adminId = adminId;
    }
    if (clientId && clientId !== 'all') {
      filter.clientId = clientId;
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) {
        filter.createdAt.$gte = new Date(`${startDate}T00:00:00.000Z`);
      }
      if (endDate) {
        filter.createdAt.$lte = new Date(`${endDate}T23:59:59.999Z`);
      }
    }
    if (search && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.referenceId = { $regex: escaped, $options: 'i' };
    }

    const dbSort = sortBy === 'date_asc' ? { createdAt: 1 } : { createdAt: -1 };
    const isClientSort = sortBy === 'client_asc' || sortBy === 'client_desc';

    const query = PayoutTransaction.find(filter)
      .populate('clientId', 'profile.firstName profile.lastName email')
      .populate('adminId', 'firstName lastName email')
      .populate('payoutNames', 'name amount accountNumber')
      .sort(dbSort);

    if (!isPaginated && !isClientSort && limit > 0) {
      query.limit(limit);
    }

    let transactions = await query.exec();

    if (isClientSort) {
      const dir = sortBy === 'client_asc' ? 1 : -1;
      transactions.sort((a, b) => {
        const nameA = `${a.clientId?.profile?.firstName || ''} ${a.clientId?.profile?.lastName || ''} ${a.clientId?.email || ''}`.trim().toLowerCase();
        const nameB = `${b.clientId?.profile?.firstName || ''} ${b.clientId?.profile?.lastName || ''} ${b.clientId?.email || ''}`.trim().toLowerCase();
        if (nameA < nameB) return -1 * dir;
        if (nameA > nameB) return 1 * dir;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    if (!isPaginated) {
      if (isClientSort && limit > 0) {
        transactions = transactions.slice(0, limit);
      }
      return res.status(200).json({ success: true, data: transactions });
    }

    const total = transactions.length;
    const summary = transactions.reduce(
      (acc, tx) => {
        acc.totalGrossUSD += tx.grossAmountUSD || 0;
        acc.totalFeeUSD += tx.feeAmountUSD || 0;
        acc.totalNetUSD += tx.netAmountUSD || 0;
        acc.totalProfitUSD += tx.totalProfitUSD || 0;
        return acc;
      },
      { totalGrossUSD: 0, totalFeeUSD: 0, totalNetUSD: 0, totalProfitUSD: 0 }
    );

    const pages = limit > 0 ? Math.max(1, Math.ceil(total / limit)) : 1;
    const pagedData = limit > 0 ? transactions.slice((page - 1) * limit, page * limit) : transactions;

    // For historical transactions without payoutItems, reconstruct per-name paid amounts from PaymentRecord
    const missingItemTxIds = pagedData
      .filter((tx) => !tx.payoutItems || tx.payoutItems.length === 0)
      .map((tx) => tx._id);

    const recordsByTx = new Map();
    if (missingItemTxIds.length > 0) {
      const linkedRecords = await PaymentRecord.find({
        payoutTransactionId: { $in: missingItemTxIds },
        isReversed: false,
      }).select('payoutTransactionId payoutName name accountNumber amount paymentReceivedDate maturityDate');

      for (const rec of linkedRecords) {
        const txKey = String(rec.payoutTransactionId);
        if (!recordsByTx.has(txKey)) recordsByTx.set(txKey, new Map());
        const byName = recordsByTx.get(txKey);
        const nameKey = String(rec.payoutName);
        if (!byName.has(nameKey)) {
          byName.set(nameKey, {
            payoutName: rec.payoutName,
            name: rec.name,
            accountNumber: rec.accountNumber,
            amountUSD: 0,
            paymentReceivedDate: rec.paymentReceivedDate,
            maturityDate: rec.maturityDate,
          });
        }
        byName.get(nameKey).amountUSD += rec.amount || 0;
      }
    }

    const enrichedData = pagedData.map((tx) => {
      const obj = tx.toObject();
      if (!obj.payoutItems || obj.payoutItems.length === 0) {
        const fromRecords = recordsByTx.get(String(tx._id));
        if (fromRecords && fromRecords.size > 0) {
          obj.payoutItems = Array.from(fromRecords.values());
        }
      }
      return obj;
    });

    res.status(200).json({
      success: true,
      data: enrichedData,
      total,
      page,
      pages,
      summary,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

const getClientTransactions = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    
    const query = { clientId: req.user.id };
    
    const total = await PayoutTransaction.countDocuments(query);
    const transactions = await PayoutTransaction.find(query)
      .populate('adminId', 'firstName lastName')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
      
    res.status(200).json({
      success: true,
      data: {
        data: transactions,
        total,
        page,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};

module.exports = {
  getAdmins,
  getClientsByAdmin,
  getClientMaturedNames,
  getAdminMaturedStats,
  executeBatchPayout,
  getAllTransactions,
  getClientTransactions
};
