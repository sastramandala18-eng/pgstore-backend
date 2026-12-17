
const express = require("express");
const cors = require("cors");
const midtransClient = require("midtrans-client");

const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

const snap = new midtransClient.Snap({
  isProduction: false,
  serverKey: process.env.MIDTRANS_SERVER_KEY
});

// PRODUK PGSTORE
const PRODUCTS = {
  ff_5dm: {
    name: "Free Fire 5 DM",
    price: 1200
  },
  ff_12dm: {
    name: "Free Fire 12 DM",
    price: 2200
  },
  ff_20dm: {
    name: "Free Fire 20 DM",
    price: 3300
  }
};

// CEK BACKEND
app.get("/", (req, res) => {
  res.send("PGSTORE Backend Aktif!");
});

// DAFTAR PRODUK
app.get("/api/products", (req, res) => {
  res.json({
    success: true,
    products: PRODUCTS
  });
});

// PEMBUATAN PEMBAYARAN MIDTRANS
app.post("/api/create-payment", async (req, res) => {
  try {
    const { productId, customerName, customerPhone } = req.body;

    if (!process.env.MIDTRANS_SERVER_KEY) {
      return res.status(500).json({
        success: false,
        message: "Server Key Midtrans belum diatur"
      });
    }

    const product = PRODUCTS[productId];

    if (!product) {
      return res.status(400).json({
        success: false,
        message: "Produk tidak ditemukan"
      });
    }

    const orderId = "PGSTORE-" + Date.now();

    const transaction = await snap.createTransaction({
      transaction_details: {
        order_id: orderId,
        gross_amount: product.price
      },
      item_details: [{
        id: productId,
        price: product.price,
        quantity: 1,
        name: product.name
      }],
      customer_details: {
        first_name: customerName || "Pembeli PGSTORE",
        phone: customerPhone || ""
      },
      enabled_payments: ["qris"]
    });

    res.json({
      success: true,
      order_id: orderId,
      token: transaction.token,
      redirect_url: transaction.redirect_url
    });

  } catch (error) {
    console.error("MIDTRANS ERROR:", error);

    res.status(500).json({
      success: false,
      message: error.message || "Pembayaran gagal dibuat"
    });
  }
});

app.listen(PORT, () => {
  console.log("PGSTORE aktif di port " + PORT);
});
