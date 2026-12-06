
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "10kb" }));
app.use(express.static(__dirname));

app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    name: "Blank OS",
    status: "Online",
    mode: "Safe Simulation"
  });
});

app.post("/api/simulate", (req, res) => {
  const { target, message } = req.body || {};

  if (!target || !message) {
    return res.status(400).json({
      success: false,
      message: "Target and message are required."
    });
  }

  if (typeof target !== "string" ||
      typeof message !== "string" ||
      target.length > 100 ||
      message.length > 2000) {
    return res.status(400).json({
      success: false,
      message: "Invalid input or message too long."
    });
  }

  res.json({
    success: true,
    message: "Simulation completed successfully.",
    target: target,
    preview: message,
    mode: "Simulation only"
  });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Blank OS running on port ${PORT}`);
});
      
