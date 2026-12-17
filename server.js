const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const midtransClient = require("midtrans-client");

const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const MIDTRANS_SERVER_KEY = process.env.MIDTRANS_SERVER_KEY;

const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_PRODUCTION === "true",
  serverKey: MIDTRANS_SERVER_KEY
});

// Koneksi ke Supabase
async function supabase(table, query = "", options = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error("Konfigurasi Supabase belum lengkap");
  }

  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/${table}${query ? "?" + query : ""}`,
    {
      method: options.method || "GET",
      headers: {
        apikey: SUPABASE_KEY,
        "Content-Type": "application/json",
        ...(options.returnData ? { Prefer: "return=representation" } : {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    }
  );

  const result = await response.text();

  if (!response.ok) {
    throw new Error(result || "Supabase database error");
  }

  return result ? JSON.parse(result) : [];
}

// Halaman pemeriksaan backend
app.get("/", (req, res) => {
  res.send("PGSTORE Backend Aktif!");
});

// Mengambil produk aktif dari database
app.get("/api/products", async (req, res) => {
  try {
    const rows = await supabase(
      "products",
      "select=id,name,category,item_name,cost_price,sell_price&is_active=eq.true&order=category.asc"
    );

    const products = {};

    rows.forEach(product => {
      products[product.id] = {
        id: product.id,
        name: product.name,
        category: product.category,
        item_name: product.item_name,
        price: Number(product.sell_price),
        cost_price: Number(product.cost_price)
      };
    });

    res.json({ success: true, products });
  } catch (error) {
    console.error("PRODUCT ERROR:", error.message);
    res.status(500).json({
      success: false,
      message: "Gagal mengambil produk"
    });
  }
});

// Membuat pembayaran
app.post("/api/create-payment", async (req, res) => {
  try {
    if (!MIDTRANS_SERVER_KEY) {
      return res.status(500).json({
        success: false,
        message: "Server Key Midtrans belum diatur"
      });
    }

    const {
      productId,
      customerName,
      customerPhone,
      targetId,
      serverId
    } = req.body;

    if (!productId || !targetId) {
      return res.status(400).json({
        success: false,
        message: "Produk dan User ID tujuan wajib diisi"
      });
    }

    const found = await supabase(
      "products",
      `select=*&id=eq.${encodeURIComponent(productId)}&is_active=eq.true&limit=1`
    );

    const product = found[0];

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Produk tidak ditemukan atau tidak aktif"
      });
    }

    const orderId =
      "PGSTORE-" + Date.now() + "-" +
      crypto.randomBytes(3).toString("hex");

    const price = Number(product.sell_price);
    const cost = Number(product.cost_price);

    if (!Number.isSafeInteger(price) || price <= 0) {
      return res.status(400).json({
        success: false,
        message: "Harga produk belum diatur dengan benar"
      });
    }

    // Simpan pesanan sebelum membuat pembayaran
    await supabase("orders", "", {
      method: "POST",
      returnData: true,
      body: {
        order_id: orderId,
        product_id: product.id,
        product_name: product.name,
        item_name: product.item_name,
        target_id: String(targetId),
        server_id: serverId ? String(serverId) : null,
        customer_name: customerName || "Pembeli PGSTORE",
        customer_phone: customerPhone || null,
        cost_price: cost,
        gross_amount: price,
        discount_amount: 0,
        profit: price - cost,
        payment_status: "pending",
        fulfillment_status: "unprocessed"
      }
    });

    try {
      const transaction = await snap.createTransaction({
        transaction_details: {
          order_id: orderId,
          gross_amount: price
        },
        item_details: [{
          id: product.id,
          price,
          quantity: 1,
          name: product.name.substring(0, 50)
        }],
        customer_details: {
          first_name: customerName || "Pembeli PGSTORE",
          phone: customerPhone || ""
        },
        enabled_payments: ["qris"]
      });

      return res.json({
        success: true,
        order_id: orderId,
        token: transaction.token,
        redirect_url: transaction.redirect_url
      });
    } catch (paymentError) {
      await supabase(
        "orders",
        `order_id=eq.${encodeURIComponent(orderId)}`,
        {
          method: "PATCH",
          body: { payment_status: "failure" }
        }
      );

      throw paymentError;
    }
  } catch (error) {
    console.error("PAYMENT ERROR:", error.message);
    res.status(500).json({
      success: false,
      message: "Pembayaran gagal dibuat"
    });
  }
});

// Notifikasi pembayaran dari Midtrans
app.post("/api/midtrans/notification", async (req, res) => {
  try {
    const notification = req.body;

    const {
      order_id,
      status_code,
      gross_amount,
      signature_key,
      transaction_status,
      fraud_status,
      transaction_id,
      payment_type
    } = notification;

    const expectedSignature = crypto
      .createHash("sha512")
      .update(
        order_id +
        status_code +
        gross_amount +
        MIDTRANS_SERVER_KEY
      )
      .digest("hex");

    const received = Buffer.from(signature_key || "");
    const expected = Buffer.from(expectedSignature);

    if (
      received.length !== expected.length ||
      !crypto.timingSafeEqual(received, expected)
    ) {
      return res.status(403).json({
        success: false,
        message: "Signature tidak valid"
      });
    }

    let paymentStatus = "pending";

    if (transaction_status === "settlement") {
      paymentStatus = "settlement";
    } else if (
      transaction_status === "capture" &&
      fraud_status === "accept"
    ) {
      paymentStatus = "capture";
    } else if (transaction_status === "expire") {
      paymentStatus = "expire";
    } else if (transaction_status === "cancel") {
      paymentStatus = "cancel";
    } else if (transaction_status === "deny") {
      paymentStatus = "deny";
    } else if (transaction_status === "refund") {
      paymentStatus = "refund";
    } else if (transaction_status === "partial_refund") {
      paymentStatus = "partial_refund";
    }

    const existing = await supabase(
      "orders",
      `select=order_id,gross_amount&order_id=eq.${encodeURIComponent(order_id)}&limit=1`
    );

    if (!existing.length) {
      return res.status(404).json({
        success: false,
        message: "Pesanan tidak ditemukan"
      });
    }

    if (Number(existing[0].gross_amount) !== Number(gross_amount)) {
      return res.status(400).json({
        success: false,
        message: "Nominal pembayaran tidak cocok"
      });
    }

    const update = {
      payment_status: paymentStatus,
      midtrans_transaction_id: transaction_id || null,
      midtrans_payment_type: payment_type || null,
      updated_at: new Date().toISOString()
    };

    if (["settlement", "capture"].includes(paymentStatus)) {
      update.paid_at = new Date().toISOString();
    }

    await supabase(
      "orders",
      `order_id=eq.${encodeURIComponent(order_id)}`,
      {
        method: "PATCH",
        body: update
      }
    );

    res.json({ success: true });
  } catch (error) {
    console.error("NOTIFICATION ERROR:", error.message);
    res.status(500).json({
      success: false,
      message: "Gagal memproses notifikasi"
    });
  }
});

// Cek status pesanan
app.get("/api/order-status/:orderId", async (req, res) => {
  try {
    const orderId = req.params.orderId;

    const rows = await supabase(
      "orders",
      `select=order_id,product_name,item_name,target_id,server_id,gross_amount,payment_status,fulfillment_status,created_at,paid_at&order_id=eq.${encodeURIComponent(orderId)}&limit=1`
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Pesanan tidak ditemukan"
      });
    }

    res.json({ success: true, order: rows[0] });
  } catch (error) {
    console.error("STATUS ERROR:", error.message);
    res.status(500).json({
      success: false,
      message: "Gagal mengecek status pesanan"
    });
  }
});

module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log("PGSTORE aktif di port " + PORT);
  });
}
