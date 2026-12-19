import express from 'express';
import { createVisionRouter } from './visionRouter';

export function createMediaApp(): express.Application {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'media' });
  });
  app.use('/vision', createVisionRouter());
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3008);
  createMediaApp().listen(port, () => {
    console.log(`Media service listening on port ${port}`);
  });
}
