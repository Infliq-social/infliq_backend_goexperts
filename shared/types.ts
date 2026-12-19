// Shared types and interfaces for all microservices
export interface User {
  id: string;
  username: string;
  email: string;
  name: string;
  avatar?: string;
  bio?: string;
  followers: number;
  following: number;
  isVerified: boolean;
  isOnline?: boolean;
  location?: string;
  website?: string;
  lastSeen?: string;
  phoneNumber?: string;
  dateOfBirth?: string;
  gender?: 'male' | 'female' | 'other' | 'prefer-not-to-say';
  nationality?: string;
  occupation?: string;
  education?: string;
  relationshipStatus?: 'single' | 'in-relationship' | 'married' | 'divorced' | 'widowed' | 'prefer-not-to-say';
  isPrivate?: boolean;
  showEmail?: boolean;
  showPhoneNumber?: boolean;
  showDateOfBirth?: boolean;
  showLocation?: boolean;
  pushNotifications?: boolean;
  emailNotifications?: boolean;
  smsNotifications?: boolean;
  twoFactorEnabled?: boolean;
  accountStatus?: 'active' | 'suspended' | 'deleted';
  createdAt: string;
  updatedAt: string;
  coordinates?: {
    latitude: number;
    longitude: number;
  };
}

export interface Post {
  id: string;
  userId: string;
  user: User;
  content: {
    caption: string;
    media: PostMedia[];
    time: string;
  };
  stats: {
    likes: number;
    comments: number;
    shares: number;
    views: number;
  };
  coordinates?: {
    latitude: number;
    longitude: number;
  };
  location?: string;
  taggedUsers?: User[];
  hashtags?: string[];
  category?: string;
  isReel?: boolean;
  duration?: number;
  filter?: string;
  liked?: boolean;
  saved?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PostMedia {
  id: string;
  type: 'image' | 'video';
  url: string;
  thumbnail?: string;
  size?: number;
  duration?: number;
  width?: number;
  height?: number;
}

export interface Comment {
  id: string;
  postId: string;
  userId: string;
  user: User;
  text: string;
  createdAt: string;
  updatedAt: string;
  likes: User[];
  replies?: Comment[];
  parentId?: string;
}

export interface Story {
  id: string;
  userId: string;
  user: User;
  media: {
    type: 'image' | 'video';
    url: string;
  };
  caption?: string;
  viewers: User[];
  expiresAt: string;
  createdAt: string;
}

export interface Chat {
  id: string;
  participants: User[];
  type: 'direct' | 'group';
  name?: string;
  avatar?: string;
  lastMessage?: {
    text: string;
    user: User;
    createdAt: string;
  };
  unreadCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  chatId: string;
  userId: string;
  user: User;
  text: string;
  createdAt: string;
  updatedAt: string;
  media?: {
    type: 'image' | 'video' | 'audio' | 'file';
    url: string;
  };
  replyTo?: Message;
  isRead?: boolean;
  readBy?: User[];
}

export interface Notification {
  id: string;
  userId: string;
  type: 'like' | 'comment' | 'follow' | 'mention' | 'message' | 'story_view';
  fromUserId: string;
  fromUser: User;
  content: string;
  createdAt: string;
  isRead: boolean;
  target?: {
    type: 'post' | 'story' | 'profile' | 'comment';
    id: string;
  };
  postImage?: string;
}

export interface Product {
  id: string;
  sellerId: string;
  seller: User;
  name: string;
  description: string;
  price: number;
  images: string[];
  category: string;
  location?: string;
  condition: 'new' | 'like-new' | 'good' | 'fair';
  tags: string[];
  isAvailable: boolean;
  createdAt: string;
  updatedAt: string;
}

// API Response types
export interface APIResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface LoginResponse {
  token: string;
  accessToken: string;
  refreshToken: string;
  user: User;
  expiresIn: number;
}

export interface RegisterResponse {
  token: string;
  accessToken: string;
  refreshToken: string;
  user: User;
  expiresIn: number;
}

// Search types
export interface SearchResult {
  users?: User[];
  posts?: Post[];
  locations?: {
    location: string;
    posts: Post[];
    postCount: number;
  }[];
  hashtags?: {
    hashtag: string;
    postCount: number;
    recentPosts: Post[];
  }[];
  metadata?: {
    query: string;
    type: string;
    page: number;
    limit: number;
    timestamp: string;
  };
}

// Authentication types
export interface AuthToken {
  userId: string;
  email: string;
  username: string;
  iat: number;
  exp: number;
  type: 'access' | 'refresh';
}

export interface OTPData {
  phoneNumber: string;
  code: string;
  expiresAt: string;
  attempts: number;
}

// Database types
export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl?: boolean;
  pool?: {
    min: number;
    max: number;
  };
}

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
  db?: number;
  retryDelayOnFailover?: number;
  maxRetriesPerRequest?: number;
}

// Service configuration
export interface ServiceConfig {
  name: string;
  port: number;
  version: string;
  environment: 'development' | 'staging' | 'production';
  database: DatabaseConfig;
  redis: RedisConfig;
  kafka?: {
    brokers: string[];
    clientId: string;
  };
  elasticsearch?: {
    node: string;
    auth?: {
      username: string;
      password: string;
    };
  };
  aws?: {
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    s3Bucket: string;
  };
  jwt: {
    secret: string;
    expiresIn: string;
    refreshExpiresIn: string;
  };
  twilio?: {
    accountSid: string;
    authToken: string;
    phoneNumber: string;
  };
  email?: {
    host: string;
    port: number;
    secure: boolean;
    auth: {
      user: string;
      pass: string;
    };
  };
}

// Event types for Kafka
export interface Event {
  id: string;
  type: string;
  timestamp: string;
  data: any;
  source: string;
  version: string;
}

export interface UserEvent extends Event {
  type: 'user.created' | 'user.updated' | 'user.deleted' | 'user.followed' | 'user.unfollowed';
  data: {
    userId: string;
    user?: User;
    followerId?: string;
  };
}

export interface PostEvent extends Event {
  type: 'post.created' | 'post.updated' | 'post.deleted' | 'post.liked' | 'post.unliked' | 'post.commented';
  data: {
    postId: string;
    userId: string;
    post?: Post;
    commentId?: string;
  };
}

export interface NotificationEvent extends Event {
  type: 'notification.created' | 'notification.read';
  data: {
    notificationId: string;
    userId: string;
    notification?: Notification;
  };
}

// Error types
export interface APIError {
  message: string;
  status?: number;
  code?: string;
  details?: any;
}

export class CustomError extends Error {
  public status: number;
  public code: string;
  public details?: any;

  constructor(message: string, status: number = 500, code: string = 'INTERNAL_ERROR', details?: any) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.name = 'CustomError';
  }
}

// Validation schemas
export interface ValidationSchema {
  body?: any;
  query?: any;
  params?: any;
  headers?: any;
}

// Pagination
export interface PaginationOptions {
  page: number;
  limit: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

// File upload types
export interface FileUpload {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
  location?: string;
  key?: string;
}

// Analytics types
export interface AnalyticsData {
  userId: string;
  event: string;
  properties: Record<string, any>;
  timestamp: string;
  sessionId?: string;
}

export interface PostAnalytics {
  postId: string;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  impressions: number;
  reach: number;
  engagement: number;
  demographics: Record<string, any>;
  performance: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

// Rate limiting
export interface RateLimitConfig {
  windowMs: number;
  max: number;
  message: string;
  standardHeaders: boolean;
  legacyHeaders: boolean;
}

// Health check
export interface HealthCheck {
  service: string;
  status: 'healthy' | 'unhealthy';
  timestamp: string;
  uptime: number;
  version: string;
  dependencies: {
    database: 'connected' | 'disconnected';
    redis: 'connected' | 'disconnected';
    kafka?: 'connected' | 'disconnected';
    elasticsearch?: 'connected' | 'disconnected';
  };
}
