import crypto from 'crypto';
import { promisify } from 'util';

// Encryption configuration
interface EncryptionConfig {
  algorithm: string;
  keyLength: number;
  ivLength: number;
  tagLength: number;
  saltLength: number;
  iterations: number;
}

class EncryptionService {
  private config: EncryptionConfig;
  private masterKey: Buffer;

  constructor() {
    this.config = {
      algorithm: 'aes-256-gcm',
      keyLength: 32, // 256 bits
      ivLength: 16,  // 128 bits
      tagLength: 16, // 128 bits
      saltLength: 32, // 256 bits
      iterations: 100000 // PBKDF2 iterations
    };

    // Generate or load master key
    this.masterKey = this.getOrCreateMasterKey();
  }

  private getOrCreateMasterKey(): Buffer {
    const masterKeyEnv = process.env.MASTER_ENCRYPTION_KEY;
    
    if (masterKeyEnv) {
      return Buffer.from(masterKeyEnv, 'hex');
    }

    // Generate new master key (store this securely!)
    const masterKey = crypto.randomBytes(this.config.keyLength);
    console.warn('⚠️  Generated new master encryption key. Store MASTER_ENCRYPTION_KEY in environment variables!');
    console.warn(`MASTER_ENCRYPTION_KEY=${masterKey.toString('hex')}`);
    
    return masterKey;
  }

  // Generate encryption key from password
  private async deriveKey(password: string, salt: Buffer): Promise<Buffer> {
    return promisify(crypto.pbkdf2)(password, salt, this.config.iterations, this.config.keyLength, 'sha256');
  }

  // Encrypt data with master key
  encrypt(data: string): string {
    try {
      const iv = crypto.randomBytes(this.config.ivLength);
      const cipher = crypto.createCipher(this.config.algorithm, this.masterKey);
      cipher.setAAD(Buffer.from('infliq-encryption', 'utf8'));

      let encrypted = cipher.update(data, 'utf8', 'hex');
      encrypted += cipher.final('hex');
      
      const tag = cipher.getAuthTag();
      
      // Combine IV + tag + encrypted data
      const result = iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted;
      
      return result;
    } catch (error) {
      throw new Error(`Encryption failed: ${error.message}`);
    }
  }

  // Decrypt data with master key
  decrypt(encryptedData: string): string {
    try {
      const parts = encryptedData.split(':');
      if (parts.length !== 3) {
        throw new Error('Invalid encrypted data format');
      }

      const iv = Buffer.from(parts[0], 'hex');
      const tag = Buffer.from(parts[1], 'hex');
      const encrypted = parts[2];

      const decipher = crypto.createDecipher(this.config.algorithm, this.masterKey);
      decipher.setAAD(Buffer.from('infliq-encryption', 'utf8'));
      decipher.setAuthTag(tag);

      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');

      return decrypted;
    } catch (error) {
      throw new Error(`Decryption failed: ${error.message}`);
    }
  }

  // Encrypt data with password
  async encryptWithPassword(data: string, password: string): Promise<string> {
    try {
      const salt = crypto.randomBytes(this.config.saltLength);
      const key = await this.deriveKey(password, salt);
      const iv = crypto.randomBytes(this.config.ivLength);

      const cipher = crypto.createCipher(this.config.algorithm, key);
      cipher.setAAD(Buffer.from('infliq-password-encryption', 'utf8'));

      let encrypted = cipher.update(data, 'utf8', 'hex');
      encrypted += cipher.final('hex');
      
      const tag = cipher.getAuthTag();
      
      // Combine salt + IV + tag + encrypted data
      const result = salt.toString('hex') + ':' + iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted;
      
      return result;
    } catch (error) {
      throw new Error(`Password encryption failed: ${error.message}`);
    }
  }

  // Decrypt data with password
  async decryptWithPassword(encryptedData: string, password: string): Promise<string> {
    try {
      const parts = encryptedData.split(':');
      if (parts.length !== 4) {
        throw new Error('Invalid encrypted data format');
      }

      const salt = Buffer.from(parts[0], 'hex');
      const iv = Buffer.from(parts[1], 'hex');
      const tag = Buffer.from(parts[2], 'hex');
      const encrypted = parts[3];

      const key = await this.deriveKey(password, salt);

      const decipher = crypto.createDecipher(this.config.algorithm, key);
      decipher.setAAD(Buffer.from('infliq-password-encryption', 'utf8'));
      decipher.setAuthTag(tag);

      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');

      return decrypted;
    } catch (error) {
      throw new Error(`Password decryption failed: ${error.message}`);
    }
  }

  // Hash sensitive data (one-way)
  hash(data: string, salt?: string): string {
    const saltToUse = salt || crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(data, saltToUse, this.config.iterations, 64, 'sha256');
    return saltToUse + ':' + hash.toString('hex');
  }

  // Verify hashed data
  verifyHash(data: string, hash: string): boolean {
    const parts = hash.split(':');
    if (parts.length !== 2) {
      return false;
    }

    const salt = parts[0];
    const hashToVerify = parts[1];
    const computedHash = crypto.pbkdf2Sync(data, salt, this.config.iterations, 64, 'sha256');

    return crypto.timingSafeEqual(Buffer.from(hashToVerify, 'hex'), computedHash);
  }

  // Generate secure random string
  generateSecureRandom(length: number = 32): string {
    return crypto.randomBytes(length).toString('hex');
  }

  // Generate secure UUID
  generateSecureUUID(): string {
    return crypto.randomUUID();
  }

  // Encrypt PII data
  encryptPII(data: any): any {
    if (typeof data === 'string') {
      return this.encrypt(data);
    }

    if (typeof data === 'object' && data !== null) {
      const encrypted: any = {};
      for (const [key, value] of Object.entries(data)) {
        if (this.isPIIField(key)) {
          encrypted[key] = this.encrypt(String(value));
        } else {
          encrypted[key] = value;
        }
      }
      return encrypted;
    }

    return data;
  }

  // Decrypt PII data
  decryptPII(data: any): any {
    if (typeof data === 'string') {
      try {
        return this.decrypt(data);
      } catch {
        return data; // Return original if not encrypted
      }
    }

    if (typeof data === 'object' && data !== null) {
      const decrypted: any = {};
      for (const [key, value] of Object.entries(data)) {
        if (this.isPIIField(key)) {
          try {
            decrypted[key] = this.decrypt(String(value));
          } catch {
            decrypted[key] = value; // Return original if not encrypted
          }
        } else {
          decrypted[key] = value;
        }
      }
      return decrypted;
    }

    return data;
  }

  // Check if field contains PII
  private isPIIField(fieldName: string): boolean {
    const piiFields = [
      'email',
      'phone',
      'address',
      'ssn',
      'creditCard',
      'bankAccount',
      'personalId',
      'fullName',
      'dateOfBirth',
      'nationalId'
    ];

    return piiFields.some(field => 
      fieldName.toLowerCase().includes(field.toLowerCase())
    );
  }

  // Encrypt file data
  encryptFile(fileBuffer: Buffer): Buffer {
    const iv = crypto.randomBytes(this.config.ivLength);
    const cipher = crypto.createCipher(this.config.algorithm, this.masterKey);
    cipher.setAAD(Buffer.from('infliq-file-encryption', 'utf8'));

    const encrypted = Buffer.concat([
      cipher.update(fileBuffer),
      cipher.final()
    ]);

    const tag = cipher.getAuthTag();

    // Combine IV + tag + encrypted data
    return Buffer.concat([iv, tag, encrypted]);
  }

  // Decrypt file data
  decryptFile(encryptedBuffer: Buffer): Buffer {
    if (encryptedBuffer.length < this.config.ivLength + this.config.tagLength) {
      throw new Error('Invalid encrypted file format');
    }

    const iv = encryptedBuffer.subarray(0, this.config.ivLength);
    const tag = encryptedBuffer.subarray(this.config.ivLength, this.config.ivLength + this.config.tagLength);
    const encrypted = encryptedBuffer.subarray(this.config.ivLength + this.config.tagLength);

    const decipher = crypto.createDecipher(this.config.algorithm, this.masterKey);
    decipher.setAAD(Buffer.from('infliq-file-encryption', 'utf8'));
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final()
    ]);

    return decrypted;
  }

  // Generate encryption key for specific purpose
  generatePurposeKey(purpose: string): Buffer {
    const purposeBuffer = Buffer.from(purpose, 'utf8');
    return crypto.pbkdf2Sync(this.masterKey, purposeBuffer, 10000, this.config.keyLength, 'sha256');
  }

  // Encrypt with purpose-specific key
  encryptWithPurpose(data: string, purpose: string): string {
    const key = this.generatePurposeKey(purpose);
    const iv = crypto.randomBytes(this.config.ivLength);
    const cipher = crypto.createCipher(this.config.algorithm, key);
    cipher.setAAD(Buffer.from(`infliq-${purpose}`, 'utf8'));

    let encrypted = cipher.update(data, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    
    const tag = cipher.getAuthTag();
    
    return iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted;
  }

  // Decrypt with purpose-specific key
  decryptWithPurpose(encryptedData: string, purpose: string): string {
    const parts = encryptedData.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted data format');
    }

    const key = this.generatePurposeKey(purpose);
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = parts[2];

    const decipher = crypto.createDecipher(this.config.algorithm, key);
    decipher.setAAD(Buffer.from(`infliq-${purpose}`, 'utf8'));
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }
}

export default EncryptionService;
