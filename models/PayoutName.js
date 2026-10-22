const mongoose = require("mongoose");

const payoutNameSchema = new mongoose.Schema({
  name: { 
    type: String, 
    required: true,
    unique: true
  },
  nameLower: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  routingNumber: { 
    type: String, 
    required: true 
  },
  accountNumber: { 
    type: String, 
    required: true,
    unique: true
  },
  status: {
    type: String,
    enum: ["available", "allocated", "claimed"],
    default: "available"
  },
  allocatedTo: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: "User",
    default: null
  },
  claimedForSubaccount: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Subaccount",
    default: null
  },
  paymentStatus: {
    type: String,
    enum: ["not_received", "received", "matured", "paid"],
    default: "not_received"
  },
  amount: {
    type: Number,
    default: 0
  },
  paymentReceivedDate: {
    type: Date,
    default: null
  },
  maturityDate: {
    type: Date,
    default: null
  },
  profileIdentifier: {
    type: String,
    default: "",
    trim: true,
    index: true
  },
  lastPaymentSnapshot: {
    paymentRecordId: { 
      type: mongoose.Schema.Types.ObjectId, 
      ref: 'PaymentRecord', 
      default: null 
    },
    payoutNameLogId: { 
      type: mongoose.Schema.Types.ObjectId, 
      ref: 'PayoutNameLog', 
      default: null 
    },
    amount: { 
      type: Number, 
      default: null 
    },
    paymentDate: { 
      type: Date, 
      default: null 
    },
    maturityDate: { 
      type: Date, 
      default: null 
    },
    addedAt: { 
      type: Date, 
      default: null 
    },
    source: { 
      type: String, 
      enum: ['single', 'upload'], 
      default: null 
    },
    uploadHistoryId: { 
      type: mongoose.Schema.Types.ObjectId, 
      ref: 'PaymentUploadHistory', 
      default: null 
    },
    isEditable: { 
      type: Boolean, 
      default: true 
    }
  },
  isBacklog: {
    type: Boolean,
    default: false,
    index: true
  },
  claimedAt: {
    type: Date,
    default: null,
    index: true
  },
  claimBatchId: {
    type: String,
    default: null,
    index: true
  },
},{
  timestamps: true,
});

payoutNameSchema.pre("save", function (next) {
  if (this.isModified("name")) {
    this.nameLower = this.name.toLowerCase();
  }
  this.updatedAt = Date.now();
  next();
});

module.exports = mongoose.model("PayoutName", payoutNameSchema);
