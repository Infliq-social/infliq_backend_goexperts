import AWS from 'aws-sdk';
import { v4 as uuidv4 } from 'uuid';
import sharp from 'sharp';
import ffmpeg from 'fluent-ffmpeg';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

// Media types and configurations
export enum MediaType {
  IMAGE = 'image',
  VIDEO = 'video',
  AUDIO = 'audio',
  DOCUMENT = 'document'
}

export enum ImageFormat {
  JPEG = 'jpeg',
  PNG = 'png',
  WEBP = 'webp',
  AVIF = 'avif'
}

export enum VideoFormat {
  MP4 = 'mp4',
  WEBM = 'webm',
  MOV = 'mov'
}

interface MediaConfig {
  maxFileSize: number;
  allowedFormats: string[];
  quality: number;
  compressionLevel: number;
}

interface MediaProcessingOptions {
  resize?: {
    width?: number;
    height?: number;
    fit?: 'cover' | 'contain' | 'fill';
  };
  quality?: number;
  format?: string;
  watermark?: {
    text?: string;
    image?: string;
    position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center';
  };
}

interface UploadResult {
  id: string;
  url: string;
  cdnUrl: string;
  key: string;
  size: number;
  format: string;
  dimensions?: {
    width: number;
    height: number;
  };
  duration?: number; // for videos
  thumbnailUrl?: string; // for videos
}

class MediaService {
  private s3: AWS.S3;
  private cloudFront: AWS.CloudFront;
  private config: Record<MediaType, MediaConfig>;
  private bucketName: string;
  private cdnDomain: string;

  constructor() {
    // Initialize AWS services
    this.s3 = new AWS.S3({
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      region: process.env.AWS_REGION || 'us-east-1',
      signatureVersion: 'v4'
    });

    this.cloudFront = new AWS.CloudFront({
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      region: process.env.AWS_REGION || 'us-east-1'
    });

    this.bucketName = process.env.S3_BUCKET_NAME || 'infliq-media';
    this.cdnDomain = process.env.CDN_DOMAIN || 'd1234567890.cloudfront.net';

    // Media processing configurations
    this.config = {
      [MediaType.IMAGE]: {
        maxFileSize: 10 * 1024 * 1024, // 10MB
        allowedFormats: ['jpeg', 'jpg', 'png', 'webp', 'gif'],
        quality: 85,
        compressionLevel: 6
      },
      [MediaType.VIDEO]: {
        maxFileSize: 100 * 1024 * 1024, // 100MB
        allowedFormats: ['mp4', 'mov', 'avi', 'webm', 'mkv'],
        quality: 80,
        compressionLevel: 5
      },
      [MediaType.AUDIO]: {
        maxFileSize: 50 * 1024 * 1024, // 50MB
        allowedFormats: ['mp3', 'wav', 'aac', 'ogg'],
        quality: 90,
        compressionLevel: 4
      },
      [MediaType.DOCUMENT]: {
        maxFileSize: 25 * 1024 * 1024, // 25MB
        allowedFormats: ['pdf', 'doc', 'docx', 'txt', 'rtf'],
        quality: 100,
        compressionLevel: 1
      }
    };
  }

  // Upload media file
  async uploadMedia(
    file: Buffer | string,
    mediaType: MediaType,
    userId: string,
    options: MediaProcessingOptions = {}
  ): Promise<UploadResult> {
    try {
      // Generate unique file ID
      const fileId = uuidv4();
      const timestamp = Date.now();
      
      // Determine file format
      const format = await this.detectFormat(file, mediaType);
      
      // Validate file
      await this.validateFile(file, mediaType, format);
      
      // Process file based on type
      const processedFile = await this.processMedia(file, mediaType, format, options);
      
      // Generate S3 key
      const key = this.generateS3Key(userId, mediaType, format, fileId);
      
      // Upload to S3
      const uploadParams = {
        Bucket: this.bucketName,
        Key: key,
        Body: processedFile.data,
        ContentType: processedFile.contentType,
        ACL: 'public-read',
        Metadata: {
          userId,
          fileId,
          originalSize: file.length.toString(),
          processedSize: processedFile.data.length.toString(),
          uploadedAt: new Date().toISOString()
        }
      };

      const uploadResult = await this.s3.upload(uploadParams).promise();
      
      // Generate CDN URL
      const cdnUrl = `https://${this.cdnDomain}/${key}`;
      
      // Create thumbnail for videos
      let thumbnailUrl: string | undefined;
      if (mediaType === MediaType.VIDEO && processedFile.thumbnail) {
        const thumbnailKey = key.replace(/\.[^/.]+$/, '_thumb.jpg');
        await this.s3.upload({
          Bucket: this.bucketName,
          Key: thumbnailKey,
          Body: processedFile.thumbnail,
          ContentType: 'image/jpeg',
          ACL: 'public-read'
        }).promise();
        
        thumbnailUrl = `https://${this.cdnDomain}/${thumbnailKey}`;
      }

      return {
        id: fileId,
        url: uploadResult.Location,
        cdnUrl,
        key,
        size: processedFile.data.length,
        format: processedFile.format,
        dimensions: processedFile.dimensions,
        duration: processedFile.duration,
        thumbnailUrl
      };

    } catch (error) {
      throw new Error(`Media upload failed: ${error.message}`);
    }
  }

  // Process image
  private async processImage(
    file: Buffer,
    format: string,
    options: MediaProcessingOptions
  ): Promise<{ data: Buffer; contentType: string; format: string; dimensions?: any }> {
    let image = sharp(file);

    // Get image metadata
    const metadata = await image.metadata();
    const dimensions = {
      width: metadata.width!,
      height: metadata.height!
    };

    // Resize if specified
    if (options.resize) {
      image = image.resize(options.resize.width, options.resize.height, {
        fit: options.resize.fit || 'cover',
        withoutEnlargement: true
      });
    }

    // Apply quality and format
    const outputFormat = options.format || format;
    const quality = options.quality || this.config[MediaType.IMAGE].quality;

    switch (outputFormat.toLowerCase()) {
      case 'jpeg':
      case 'jpg':
        image = image.jpeg({ quality, progressive: true });
        break;
      case 'png':
        image = image.png({ quality, progressive: true });
        break;
      case 'webp':
        image = image.webp({ quality });
        break;
      case 'avif':
        image = image.avif({ quality });
        break;
      default:
        image = image.jpeg({ quality, progressive: true });
    }

    // Add watermark if specified
    if (options.watermark) {
      image = await this.addWatermark(image, options.watermark);
    }

    const processedBuffer = await image.toBuffer();
    
    return {
      data: processedBuffer,
      contentType: `image/${outputFormat}`,
      format: outputFormat,
      dimensions
    };
  }

  // Process video
  private async processVideo(
    file: Buffer,
    format: string,
    options: MediaProcessingOptions
  ): Promise<{ data: Buffer; contentType: string; format: string; duration?: number; thumbnail?: Buffer }> {
    return new Promise((resolve, reject) => {
      const tempInputPath = `/tmp/input_${uuidv4()}.${format}`;
      const tempOutputPath = `/tmp/output_${uuidv4()}.mp4`;
      const tempThumbnailPath = `/tmp/thumb_${uuidv4()}.jpg`;

      // Write input file
      fs.writeFileSync(tempInputPath, file);

      let command = ffmpeg(tempInputPath);

      // Video processing options
      if (options.resize) {
        const scale = `${options.resize.width || 1920}:${options.resize.height || 1080}`;
        command = command.size(scale);
      }

      // Quality settings
      const quality = options.quality || this.config[MediaType.VIDEO].quality;
      command = command
        .videoCodec('libx264')
        .audioCodec('aac')
        .videoBitrate('1000k')
        .audioBitrate('128k')
        .format('mp4')
        .outputOptions([
          '-preset fast',
          '-crf 23',
          '-movflags +faststart'
        ]);

      // Generate thumbnail
      command = command.screenshots({
        timestamps: ['10%'],
        filename: 'thumb.jpg',
        folder: '/tmp',
        size: '320x240'
      });

      command
        .on('end', async () => {
          try {
            const processedBuffer = fs.readFileSync(tempOutputPath);
            const thumbnailBuffer = fs.readFileSync(tempThumbnailPath);
            
            // Get video duration
            const duration = await this.getVideoDuration(tempInputPath);

            // Cleanup temp files
            [tempInputPath, tempOutputPath, tempThumbnailPath].forEach(file => {
              if (fs.existsSync(file)) fs.unlinkSync(file);
            });

            resolve({
              data: processedBuffer,
              contentType: 'video/mp4',
              format: 'mp4',
              duration,
              thumbnail: thumbnailBuffer
            });
          } catch (error) {
            reject(error);
          }
        })
        .on('error', (error) => {
          // Cleanup temp files
          [tempInputPath, tempOutputPath, tempThumbnailPath].forEach(file => {
            if (fs.existsSync(file)) fs.unlinkSync(file);
          });
          reject(error);
        })
        .save(tempOutputPath);
    });
  }

  // Process audio
  private async processAudio(
    file: Buffer,
    format: string,
    options: MediaProcessingOptions
  ): Promise<{ data: Buffer; contentType: string; format: string }> {
    return new Promise((resolve, reject) => {
      const tempInputPath = `/tmp/input_${uuidv4()}.${format}`;
      const tempOutputPath = `/tmp/output_${uuidv4()}.mp3`;

      fs.writeFileSync(tempInputPath, file);

      ffmpeg(tempInputPath)
        .audioCodec('libmp3lame')
        .audioBitrate('128k')
        .format('mp3')
        .on('end', () => {
          try {
            const processedBuffer = fs.readFileSync(tempOutputPath);
            
            // Cleanup temp files
            [tempInputPath, tempOutputPath].forEach(file => {
              if (fs.existsSync(file)) fs.unlinkSync(file);
            });

            resolve({
              data: processedBuffer,
              contentType: 'audio/mpeg',
              format: 'mp3'
            });
          } catch (error) {
            reject(error);
          }
        })
        .on('error', (error) => {
          // Cleanup temp files
          [tempInputPath, tempOutputPath].forEach(file => {
            if (fs.existsSync(file)) fs.unlinkSync(file);
          });
          reject(error);
        })
        .save(tempOutputPath);
    });
  }

  // Main media processing method
  private async processMedia(
    file: Buffer,
    mediaType: MediaType,
    format: string,
    options: MediaProcessingOptions
  ): Promise<any> {
    switch (mediaType) {
      case MediaType.IMAGE:
        return this.processImage(file, format, options);
      case MediaType.VIDEO:
        return this.processVideo(file, format, options);
      case MediaType.AUDIO:
        return this.processAudio(file, format, options);
      case MediaType.DOCUMENT:
        return {
          data: file,
          contentType: this.getContentType(format),
          format
        };
      default:
        throw new Error(`Unsupported media type: ${mediaType}`);
    }
  }

  // Detect file format
  private async detectFormat(file: Buffer, mediaType: MediaType): Promise<string> {
    // Use file signatures (magic numbers) to detect format
    const signatures = {
      'jpeg': [0xFF, 0xD8, 0xFF],
      'png': [0x89, 0x50, 0x4E, 0x47],
      'gif': [0x47, 0x49, 0x46],
      'mp4': [0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70],
      'pdf': [0x25, 0x50, 0x44, 0x46]
    };

    for (const [format, signature] of Object.entries(signatures)) {
      if (this.matchesSignature(file, signature)) {
        return format;
      }
    }

    // Fallback to common extensions based on media type
    const defaultFormats = {
      [MediaType.IMAGE]: 'jpeg',
      [MediaType.VIDEO]: 'mp4',
      [MediaType.AUDIO]: 'mp3',
      [MediaType.DOCUMENT]: 'pdf'
    };

    return defaultFormats[mediaType];
  }

  // Check if file matches signature
  private matchesSignature(file: Buffer, signature: number[]): boolean {
    if (file.length < signature.length) return false;
    
    for (let i = 0; i < signature.length; i++) {
      if (file[i] !== signature[i]) return false;
    }
    
    return true;
  }

  // Validate file
  private async validateFile(file: Buffer, mediaType: MediaType, format: string): Promise<void> {
    const config = this.config[mediaType];
    
    // Check file size
    if (file.length > config.maxFileSize) {
      throw new Error(`File size exceeds maximum allowed size of ${config.maxFileSize} bytes`);
    }

    // Check format
    if (!config.allowedFormats.includes(format.toLowerCase())) {
      throw new Error(`File format ${format} is not allowed for ${mediaType}`);
    }

    // Additional validation for images
    if (mediaType === MediaType.IMAGE) {
      try {
        const metadata = await sharp(file).metadata();
        if (!metadata.width || !metadata.height) {
          throw new Error('Invalid image file');
        }
      } catch (error) {
        throw new Error('Invalid image file format');
      }
    }
  }

  // Generate S3 key
  private generateS3Key(userId: string, mediaType: MediaType, format: string, fileId: string): string {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    
    return `${mediaType}/${year}/${month}/${day}/${userId}/${fileId}.${format}`;
  }

  // Get content type
  private getContentType(format: string): string {
    const contentTypes = {
      'jpeg': 'image/jpeg',
      'jpg': 'image/jpeg',
      'png': 'image/png',
      'gif': 'image/gif',
      'webp': 'image/webp',
      'mp4': 'video/mp4',
      'mov': 'video/quicktime',
      'mp3': 'audio/mpeg',
      'wav': 'audio/wav',
      'pdf': 'application/pdf',
      'doc': 'application/msword',
      'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    };

    return contentTypes[format.toLowerCase()] || 'application/octet-stream';
  }

  // Add watermark to image
  private async addWatermark(image: sharp.SharpInstance, watermark: any): Promise<sharp.SharpInstance> {
    if (watermark.text) {
      // Add text watermark
      const svg = `
        <svg width="200" height="50">
          <text x="10" y="30" font-family="Arial" font-size="20" fill="rgba(255,255,255,0.7)">
            ${watermark.text}
          </text>
        </svg>
      `;
      
      return image.composite([{
        input: Buffer.from(svg),
        gravity: watermark.position || 'bottom-right'
      }]);
    }

    return image;
  }

  // Get video duration
  private async getVideoDuration(filePath: string): Promise<number> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err, metadata) => {
        if (err) {
          reject(err);
        } else {
          resolve(metadata.format.duration || 0);
        }
      });
    });
  }

  // Generate presigned URL for upload
  async generatePresignedUploadUrl(
    userId: string,
    mediaType: MediaType,
    format: string,
    expiresIn: number = 3600
  ): Promise<{ uploadUrl: string; key: string; cdnUrl: string }> {
    const fileId = uuidv4();
    const key = this.generateS3Key(userId, mediaType, format, fileId);
    
    const params = {
      Bucket: this.bucketName,
      Key: key,
      Expires: expiresIn,
      ContentType: this.getContentType(format),
      ACL: 'public-read'
    };

    const uploadUrl = await this.s3.getSignedUrlPromise('putObject', params);
    const cdnUrl = `https://${this.cdnDomain}/${key}`;

    return { uploadUrl, key, cdnUrl };
  }

  // Generate presigned URL for download
  async generatePresignedDownloadUrl(key: string, expiresIn: number = 3600): Promise<string> {
    const params = {
      Bucket: this.bucketName,
      Key: key,
      Expires: expiresIn
    };

    return this.s3.getSignedUrlPromise('getObject', params);
  }

  // Delete media file
  async deleteMedia(key: string): Promise<void> {
    try {
      await this.s3.deleteObject({
        Bucket: this.bucketName,
        Key: key
      }).promise();

      // Also delete thumbnail if it exists
      const thumbnailKey = key.replace(/\.[^/.]+$/, '_thumb.jpg');
      try {
        await this.s3.deleteObject({
          Bucket: this.bucketName,
          Key: thumbnailKey
        }).promise();
      } catch (error) {
        // Thumbnail might not exist, ignore error
      }
    } catch (error) {
      throw new Error(`Failed to delete media: ${error.message}`);
    }
  }

  // Get media metadata
  async getMediaMetadata(key: string): Promise<any> {
    try {
      const result = await this.s3.headObject({
        Bucket: this.bucketName,
        Key: key
      }).promise();

      return {
        size: result.ContentLength,
        contentType: result.ContentType,
        lastModified: result.LastModified,
        metadata: result.Metadata
      };
    } catch (error) {
      throw new Error(`Failed to get media metadata: ${error.message}`);
    }
  }

  // Create CloudFront invalidation
  async invalidateCDN(paths: string[]): Promise<void> {
    try {
      const params = {
        DistributionId: process.env.CLOUDFRONT_DISTRIBUTION_ID,
        InvalidationBatch: {
          CallerReference: `invalidation-${Date.now()}`,
          Paths: {
            Quantity: paths.length,
            Items: paths
          }
        }
      };

      await this.cloudFront.createInvalidation(params).promise();
    } catch (error) {
      throw new Error(`CDN invalidation failed: ${error.message}`);
    }
  }

  // Optimize images for different devices
  async generateResponsiveImages(
    originalKey: string,
    userId: string
  ): Promise<{ [size: string]: string }> {
    try {
      // Get original image from S3
      const originalObject = await this.s3.getObject({
        Bucket: this.bucketName,
        Key: originalKey
      }).promise();

      const originalImage = sharp(originalObject.Body as Buffer);
      const metadata = await originalImage.metadata();

      const sizes = {
        thumbnail: { width: 150, height: 150 },
        small: { width: 400, height: 400 },
        medium: { width: 800, height: 800 },
        large: { width: 1200, height: 1200 }
      };

      const responsiveImages: { [size: string]: string } = {};

      for (const [sizeName, dimensions] of Object.entries(sizes)) {
        const resizedImage = await originalImage
          .resize(dimensions.width, dimensions.height, {
            fit: 'cover',
            withoutEnlargement: true
          })
          .jpeg({ quality: 85, progressive: true })
          .toBuffer();

        const resizedKey = originalKey.replace(/\.[^/.]+$/, `_${sizeName}.jpg`);
        
        await this.s3.upload({
          Bucket: this.bucketName,
          Key: resizedKey,
          Body: resizedImage,
          ContentType: 'image/jpeg',
          ACL: 'public-read'
        }).promise();

        responsiveImages[sizeName] = `https://${this.cdnDomain}/${resizedKey}`;
      }

      return responsiveImages;
    } catch (error) {
      throw new Error(`Responsive image generation failed: ${error.message}`);
    }
  }
}

export default MediaService;
