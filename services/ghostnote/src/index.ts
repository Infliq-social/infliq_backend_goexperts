import express from 'express';
import { authenticateToken } from '../../shared/auth';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { createDatabaseConnection } from '../../shared/database';
import { Logger } from '../../shared/utils';

interface GhostNote {
  id: string;
  content: string;
  anonymous_name: string;
  lat: number;
  lng: number;
  radius: number;
  tile_id: string;
  expires_at: Date;
  created_at: Date;
  reaction_counts: Record<string, number>;
}

class GhostNoteService {
  private app: express.Application;
  private logger: Logger;
  private db: any;

  constructor() {
    this.app = express();
    this.logger = Logger.getInstance('GhostNote-Service');
    this.db = createDatabaseConnection({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME || 'infliq',
      username: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      ssl: false,
    });

    this.setupMiddleware();
    this.setupRoutes();
    // Initialize database asynchronously
    this.initializeDatabase().catch((error) => {
      this.logger.error('Failed to initialize database:', error);
    });
  }

  private setupMiddleware(): void {
    this.app.use(express.json());
    this.app.use((req, res, next) => {
      this.logger.info(`${req.method} ${req.path}`);
      next();
    });
  }

  private async initializeDatabase(): Promise<void> {
    try {
      // Create ghostnotes table if it doesn't exist
      await this.db.schema.hasTable('ghostnotes').then(async (exists: boolean) => {
        if (!exists) {
          await this.db.schema.createTable('ghostnotes', (table: any) => {
            table.uuid('id').primary();
            table.text('content').notNullable();
            table.string('anonymous_name', 50).notNullable();
            table.decimal('lat', 10, 8).notNullable();
            table.decimal('lng', 11, 8).notNullable();
            table.decimal('radius', 10, 2).defaultTo(100);
            table.string('tile_id', 50);
            table.timestamp('expires_at').notNullable();
            table.timestamp('created_at').defaultTo(this.db.fn.now());
            table.json('reaction_counts').defaultTo('{}');
            table.index(['lat', 'lng']);
            table.index('tile_id');
            table.index('expires_at');
          });
          this.logger.info('GhostNotes table created');
        }
      });

      // Create reactions table if it doesn't exist
      await this.db.schema.hasTable('ghostnote_reactions').then(async (exists: boolean) => {
        if (!exists) {
          await this.db.schema.createTable('ghostnote_reactions', (table: any) => {
            table.uuid('id').primary();
            table.uuid('ghostnote_id').references('id').inTable('ghostnotes').onDelete('CASCADE');
            table.uuid('user_id').notNullable();
            table.string('emoji', 10).notNullable();
            table.timestamp('created_at').defaultTo(this.db.fn.now());
            table.unique(['ghostnote_id', 'user_id', 'emoji']);
            table.index('ghostnote_id');
          });
          this.logger.info('GhostNote reactions table created');
        }
      });
    } catch (error) {
      this.logger.error('Database initialization error:', error);
    }
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        service: 'GhostNote Service',
        status: 'healthy',
        timestamp: new Date().toISOString(),
      });
    });

    // Create GhostNote
    this.app.post('/create', authenticateToken, this.createGhostNote.bind(this));

    // Get nearby GhostNotes
    this.app.get('/nearby', authenticateToken, this.getNearbyGhostNotes.bind(this));

    // React to GhostNote
    this.app.post('/react', authenticateToken, this.reactToGhostNote.bind(this));

    // Delete GhostNote (for moderation)
    this.app.delete('/:id', authenticateToken, this.deleteGhostNote.bind(this));
  }

  // Moderation check
  private checkContentModeration(content: string): { valid: boolean; reason?: string } {
    const lowerContent = content.toLowerCase();

    // Check for personal information
    const phonePattern = /\b(phone|number|call|text|dm|message)\s*:?\s*[\d\s\-\(\)]+\b/i;
    const phoneNumberPattern = /\b\d{10,}\b/;
    const namePattern = /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/;

    if (phonePattern.test(content) || phoneNumberPattern.test(content)) {
      return { valid: false, reason: 'Phone numbers detected' };
    }

    if (namePattern.test(content)) {
      return { valid: false, reason: 'Personal names detected' };
    }

    // Basic vulgarity check (in production, use proper moderation API)
    const vulgarWords = ['vulgar', 'explicit', 'adult', 'harassment'];
    for (const word of vulgarWords) {
      if (lowerContent.includes(word)) {
        return { valid: false, reason: 'Inappropriate content detected' };
      }
    }

    return { valid: true };
  }

  // Calculate tile_id from coordinates
  private calculateTileId(lat: number, lng: number): string {
    const tileSize = 0.001; // ~100m
    const tileLat = Math.floor(lat / tileSize);
    const tileLng = Math.floor(lng / tileSize);
    return `${tileLat}_${tileLng}`;
  }

  // Calculate distance using Haversine formula
  private calculateDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6371e3; // Earth radius in meters
    const φ1 = lat1 * Math.PI / 180;
    const φ2 = lat2 * Math.PI / 180;
    const Δφ = (lat2 - lat1) * Math.PI / 180;
    const Δλ = (lng2 - lng1) * Math.PI / 180;

    const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) +
              Math.cos(φ1) * Math.cos(φ2) *
              Math.sin(Δλ/2) * Math.sin(Δλ/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));

    return R * c; // Distance in meters
  }

  private async createGhostNote(req: Request, res: Response): Promise<void> {
    try {
      const { content, lat, lng, radius = 100, anonymous_name, tile_id } = req.body;
      const userId = req.user?.id;

      if (!content || !lat || !lng || !anonymous_name) {
        res.status(400).json({
          success: false,
          error: 'Content, location, and anonymous_name are required',
        });
        return;
      }

      if (content.length > 120) {
        res.status(400).json({
          success: false,
          error: 'Content must be 120 characters or less',
        });
        return;
      }

      // Moderation check
      const moderation = this.checkContentModeration(content);
      if (!moderation.valid) {
        res.status(400).json({
          success: false,
          error: `GhostNotes must remain safe and anonymous. ${moderation.reason}`,
        });
        return;
      }

      const ghostNoteId = uuidv4();
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 24); // 24 hours expiry

      const calculatedTileId = tile_id || this.calculateTileId(lat, lng);

      const ghostNote = {
        id: ghostNoteId,
        content,
        anonymous_name,
        lat: parseFloat(lat),
        lng: parseFloat(lng),
        radius: parseFloat(radius),
        tile_id: calculatedTileId,
        expires_at: expiresAt,
        reaction_counts: {},
      };

      await this.db('ghostnotes').insert(ghostNote);

      this.logger.info(`GhostNote created: ${ghostNoteId}`);

      res.json({
        success: true,
        id: ghostNoteId,
        ghostnote: ghostNote,
      });
    } catch (error: any) {
      this.logger.error('Create GhostNote error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to create GhostNote',
      });
    }
  }

  private async getNearbyGhostNotes(req: Request, res: Response): Promise<void> {
    try {
      const { lat, lng } = req.query;
      const userLat = parseFloat(lat as string);
      const userLng = parseFloat(lng as string);

      if (!lat || !lng || isNaN(userLat) || isNaN(userLng)) {
        res.status(400).json({
          success: false,
          error: 'Valid latitude and longitude are required',
        });
        return;
      }

      // Get all non-expired GhostNotes
      const now = new Date();
      const allGhostNotes = await this.db('ghostnotes')
        .where('expires_at', '>', now)
        .select('*');

      // Filter by distance (100m radius)
      const nearbyGhostNotes = allGhostNotes.filter((note: any) => {
        const distance = this.calculateDistance(
          userLat,
          userLng,
          parseFloat(note.lat),
          parseFloat(note.lng)
        );
        return distance <= (note.radius || 100);
      });

      // Parse reaction_counts JSON
      const formattedNotes = nearbyGhostNotes.map((note: any) => ({
        ...note,
        reaction_counts: typeof note.reaction_counts === 'string'
          ? JSON.parse(note.reaction_counts)
          : note.reaction_counts || {},
      }));

      res.json({
        success: true,
        ghostnotes: formattedNotes,
      });
    } catch (error: any) {
      this.logger.error('Get nearby GhostNotes error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to fetch nearby GhostNotes',
      });
    }
  }

  private async reactToGhostNote(req: Request, res: Response): Promise<void> {
    try {
      const { ghostnote_id, emoji } = req.body;
      const userId = req.user?.id;

      if (!ghostnote_id || !emoji) {
        res.status(400).json({
          success: false,
          error: 'GhostNote ID and emoji are required',
        });
        return;
      }

      const allowedEmojis = ['👍', '❤️', '😮', '😂', '😢', '👀'];
      if (!allowedEmojis.includes(emoji)) {
        res.status(400).json({
          success: false,
          error: 'Invalid emoji',
        });
        return;
      }

      // Check if user already reacted with this emoji
      const existingReaction = await this.db('ghostnote_reactions')
        .where({
          ghostnote_id,
          user_id: userId,
          emoji,
        })
        .first();

      if (existingReaction) {
        res.json({
          success: true,
          message: 'Already reacted',
        });
        return;
      }

      // Add reaction
      await this.db('ghostnote_reactions').insert({
        id: uuidv4(),
        ghostnote_id,
        user_id: userId,
        emoji,
      });

      // Update reaction counts
      const ghostNote = await this.db('ghostnotes')
        .where('id', ghostnote_id)
        .first();

      if (ghostNote) {
        const reactionCounts = typeof ghostNote.reaction_counts === 'string'
          ? JSON.parse(ghostNote.reaction_counts)
          : ghostNote.reaction_counts || {};

        reactionCounts[emoji] = (reactionCounts[emoji] || 0) + 1;

        await this.db('ghostnotes')
          .where('id', ghostnote_id)
          .update({
            reaction_counts: JSON.stringify(reactionCounts),
          });
      }

      res.json({
        success: true,
        message: 'Reaction added',
      });
    } catch (error: any) {
      this.logger.error('React to GhostNote error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to react to GhostNote',
      });
    }
  }

  private async deleteGhostNote(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user?.id;

      // Check if GhostNote exists
      const ghostNote = await this.db('ghostnotes')
        .where('id', id)
        .first();

      if (!ghostNote) {
        res.status(404).json({
          success: false,
          error: 'GhostNote not found',
        });
        return;
      }

      // Delete GhostNote (cascade will delete reactions)
      await this.db('ghostnotes')
        .where('id', id)
        .delete();

      this.logger.info(`GhostNote deleted: ${id}`);

      res.json({
        success: true,
        message: 'GhostNote deleted',
      });
    } catch (error: any) {
      this.logger.error('Delete GhostNote error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to delete GhostNote',
      });
    }
  }

  public getApp(): express.Application {
    return this.app;
  }
}

// Export service instance
export default GhostNoteService;

// If running as standalone service
if (require.main === module) {
  const service = new GhostNoteService();
  const port = process.env.PORT || 3015;
  service.getApp().listen(port, () => {
    console.log(`GhostNote Service running on port ${port}`);
  });
}

