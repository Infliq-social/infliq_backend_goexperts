import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { connectDB } from './config/db.js';
import authRoutes from './routes/authRoutes.js';

const app = express();
app.use(helmet());
app.use(cors({ origin: '*'}));
app.use(express.json());
app.use(morgan('tiny'));

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120
});
app.use(limiter);

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/auth', authRoutes);

const PORT = process.env.PORT || 4001;
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`OTP Auth service listening on :${PORT}`);
  });
}).catch(err => {
  console.error('Failed to start service', err);
  process.exit(1);
});


