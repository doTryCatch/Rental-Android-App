import express from "express";
import cors from "cors";
import multer from "multer";
import multerS3 from "multer-s3";
import AWS from "aws-sdk";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { body, validationResult } from "express-validator";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { query } from "./db.js";

dotenv.config();

const app = express();
const port = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || "your-secret-key-change-in-production";

app.use(cors({ origin: process.env.CORS_ORIGIN || "*" }));
app.use(express.json());

// Configure AWS S3 client (optional - only if credentials are provided)
let s3 = null;
let upload = null;

if (process.env.S3_BUCKET && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
  AWS.config.update({
    region: process.env.AWS_REGION || "us-east-1",
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  });
  s3 = new AWS.S3();

  // Multer S3 storage for multiple files
  upload = multer({
    storage: multerS3({
      s3,
      bucket: process.env.S3_BUCKET,
      acl: "public-read",
      key: (req, file, cb) => {
        const ext = file.originalname.split(".").pop();
        const timestamp = Date.now();
        const random = Math.random().toString(36).substring(7);
        const folder = (file.fieldname || "").toLowerCase().includes("video") ? "videos" : "images";
        cb(null, `${folder}/${timestamp}-${random}.${ext}`);
      },
      contentType: multerS3.AUTO_CONTENT_TYPE,
    }),
  });
} else {
  console.warn("⚠️  AWS S3 not configured - storing uploads locally in ./uploads");

  // Ensure uploads directories exist
  const uploadsDir = path.join(process.cwd(), "uploads");
  const imagesDir = path.join(uploadsDir, "images");
  const videosDir = path.join(uploadsDir, "videos");
  try {
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);
    if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir);
    if (!fs.existsSync(videosDir)) fs.mkdirSync(videosDir);
  } catch (e) {
    console.error("Failed to create uploads directories", e);
  }

  const storage = multer.diskStorage({
    destination: (req, file, cb) => {
      const folder = (file.fieldname || "").toLowerCase().includes("video") ? videosDir : imagesDir;
      cb(null, folder);
    },
    filename: (req, file, cb) => {
      const ext = file.originalname.split('.').pop();
      const timestamp = Date.now();
      const random = Math.random().toString(36).substring(7);
      cb(null, `${timestamp}-${random}.${file.fieldname || 'file'}.${ext}`);
    }
  });

  upload = multer({ storage });

  // Serve uploaded files statically
  app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));
}

// JWT Authentication Middleware
function adminAuth(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ error: "No token provided" });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.adminId = decoded.id;
    req.adminUsername = decoded.username;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// Initialize admin user if not exists
async function initAdmin() {
  const maxAttempts = parseInt(process.env.INIT_ADMIN_RETRY || '5', 10);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await query("SELECT COUNT(*) FROM admins");
      if (parseInt(result.rows[0].count) === 0) {
        const defaultUsername = process.env.ADMIN_USERNAME || "admin";
        const defaultPassword = process.env.ADMIN_PASSWORD || "admin123";
        const passwordHash = await bcrypt.hash(defaultPassword, 10);

        await query(
          "INSERT INTO admins (username, password_hash) VALUES ($1, $2)",
          [defaultUsername, passwordHash]
        );
        console.log(`✅ Default admin created: ${defaultUsername} / ${defaultPassword}`);
      }
      return;
    } catch (err) {
      console.error(`Error initializing admin (attempt ${attempt}/${maxAttempts}):`, err.message || err);
      if (attempt < maxAttempts) {
        const delay = attempt * 2000;
        console.log(`Retrying in ${delay}ms...`);
        await new Promise((r) => setTimeout(r, delay));
      } else {
        console.error('Failed to initialize admin after retries');
      }
    }
  }
}

// Health check
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

// Admin Login
app.post(
  "/api/admin/login",
  [
    body("username").notEmpty().trim(),
    body("password").notEmpty(),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { username, password } = req.body;

    try {
      const result = await query(
        "SELECT id, username, password_hash FROM admins WHERE username = $1",
        [username]
      );

      if (result.rows.length === 0) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      const admin = result.rows[0];
      const isValid = await bcrypt.compare(password, admin.password_hash);

      if (!isValid) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      const token = jwt.sign(
        { id: admin.id, username: admin.username },
        JWT_SECRET,
        { expiresIn: "7d" }
      );

      res.json({
        token,
        username: admin.username,
        message: "Login successful",
      });
    } catch (err) {
      console.error("Error during login:", err);
      res.status(500).json({ error: "Login failed" });
    }
  }
);

// Get all properties (public - no auth required)
app.get("/api/properties", async (_req, res) => {
  try {
    const result = await query(
      `SELECT id, title, description, price, location, whatsapp,
       image_urls AS "imageUrls", video_urls AS "videoUrls",
       average_rating AS "averageRating", total_ratings AS "totalRatings",
       created_at AS "createdAt"
       FROM properties
       ORDER BY created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching properties", err);
    res.status(500).json({ error: "Failed to fetch properties" });
  }
});

// Submit rating for a property (public - no auth required)
app.post(
  "/api/properties/:id/rating",
  [
    body("rating").isFloat({ min: 0, max: 5 }).withMessage("Rating must be between 0 and 5"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { id } = req.params;
    const { rating } = req.body;

    try {
      // Check if property exists
      const propertyCheck = await query("SELECT id FROM properties WHERE id = $1", [id]);
      if (propertyCheck.rows.length === 0) {
        return res.status(404).json({ error: "Property not found" });
      }

      // Insert rating
      await query(
        "INSERT INTO property_ratings (property_id, rating) VALUES ($1, $2)",
        [id, rating]
      );

      // Calculate new average rating
      const ratingsResult = await query(
        `SELECT AVG(rating) as avg_rating, COUNT(*) as total
         FROM property_ratings WHERE property_id = $1`,
        [id]
      );

      const avgRating = parseFloat(ratingsResult.rows[0].avg_rating) || 0;
      const totalRatings = parseInt(ratingsResult.rows[0].total) || 0;

      // Update property with new rating
      await query(
        `UPDATE properties
         SET average_rating = $1, total_ratings = $2
         WHERE id = $3`,
        [avgRating, totalRatings, id]
      );

      res.json({
        success: true,
        averageRating: avgRating,
        totalRatings: totalRatings,
        message: "Rating submitted successfully",
      });
    } catch (err) {
      console.error("Error submitting rating:", err);
      res.status(500).json({ error: "Failed to submit rating" });
    }
  }
);

// Create property (admin only - requires JWT)
app.post(
  "/api/properties",
  adminAuth,
  [
    body("title").isLength({ min: 2 }).trim(),
    body("description").isLength({ min: 10 }).trim(),
    body("location").isLength({ min: 2 }).trim(),
    body("whatsapp").isLength({ min: 6 }).trim(),
    body("price").optional().isFloat({ min: 0 }),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const {
      title,
      description,
      price = null,
      location,
      whatsapp,
      imageUrls = null, // Can be JSON array of URLs
    } = req.body;

    // We now accept only URL arrays via JSON in the request body (no file uploads)
    let imageUrlsArray = [];
    let videoUrlsArray = [];

    if (imageUrls) {
      try {
        const parsedUrls = typeof imageUrls === "string" ? JSON.parse(imageUrls) : imageUrls;
        if (Array.isArray(parsedUrls)) imageUrlsArray = parsedUrls;
      } catch (e) {
        console.warn("Failed to parse imageUrls:", e);
      }
    }

    if (req.body.videoUrls) {
      try {
        const parsedVideos = typeof req.body.videoUrls === "string" ? JSON.parse(req.body.videoUrls) : req.body.videoUrls;
        if (Array.isArray(parsedVideos)) videoUrlsArray = parsedVideos;
      } catch (e) {
        console.warn("Failed to parse videoUrls:", e);
      }
    }

    try {
      const result = await query(
        `INSERT INTO properties (title, description, price, location, whatsapp, image_urls, video_urls)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, title, description, price, location, whatsapp,
         image_urls AS "imageUrls", video_urls AS "videoUrls",
         average_rating AS "averageRating", total_ratings AS "totalRatings",
         created_at AS "createdAt"`,
        [
          title,
          description,
          price,
          location,
          whatsapp,
          JSON.stringify(imageUrlsArray),
          JSON.stringify(videoUrlsArray),
        ]
      );
      res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error("Error inserting property", err);
      res.status(500).json({ error: "Failed to create property" });
    }
  }
);

// Initialize admin on startup
initAdmin();

app.listen(port, () => {
  console.log(`API listening on port ${port}`);
  console.log(`JWT Secret: ${JWT_SECRET.substring(0, 10)}...`);
});
