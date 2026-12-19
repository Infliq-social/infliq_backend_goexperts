const swaggerDefinition = {
  openapi: '3.0.0',
  info: {
    title: 'Infliq Social Media API',
    version: '1.0.0',
    description: 'Production-ready microservice API for Infliq Social Media Platform',
    contact: {
      name: 'Infliq Team',
      email: 'api@infliq.com',
      url: 'https://infliq.com'
    },
    license: {
      name: 'MIT',
      url: 'https://opensource.org/licenses/MIT'
    }
  },
  servers: [
    {
      url: 'https://api.infliq.com',
      description: 'Production server'
    },
    {
      url: 'https://staging-api.infliq.com',
      description: 'Staging server'
    },
    {
      url: 'http://localhost:3000',
      description: 'Development server'
    }
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT'
      }
    },
    schemas: {
      User: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          username: {
            type: 'string',
            example: 'johndoe'
          },
          email: {
            type: 'string',
            format: 'email',
            example: 'john@example.com'
          },
          name: {
            type: 'string',
            example: 'John Doe'
          },
          avatar: {
            type: 'string',
            format: 'uri',
            example: 'https://api.infliq.com/uploads/avatars/avatar_123.jpg'
          },
          bio: {
            type: 'string',
            example: 'Software developer and tech enthusiast'
          },
          followers: {
            type: 'integer',
            example: 1250
          },
          following: {
            type: 'integer',
            example: 340
          },
          isVerified: {
            type: 'boolean',
            example: false
          },
          isOnline: {
            type: 'boolean',
            example: true
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            example: '2024-01-15T10:30:00Z'
          }
        }
      },
      Post: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          user: {
            $ref: '#/components/schemas/User'
          },
          content: {
            type: 'object',
            properties: {
              caption: {
                type: 'string',
                example: 'Beautiful sunset today! #sunset #nature'
              },
              media: {
                type: 'array',
                items: {
                  $ref: '#/components/schemas/PostMedia'
                }
              },
              time: {
                type: 'string',
                format: 'date-time',
                example: '2024-01-15T10:30:00Z'
              }
            }
          },
          stats: {
            type: 'object',
            properties: {
              likes: {
                type: 'integer',
                example: 42
              },
              comments: {
                type: 'integer',
                example: 8
              },
              shares: {
                type: 'integer',
                example: 3
              },
              views: {
                type: 'integer',
                example: 156
              }
            }
          },
          liked: {
            type: 'boolean',
            example: false
          },
          saved: {
            type: 'boolean',
            example: false
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            example: '2024-01-15T10:30:00Z'
          }
        }
      },
      PostMedia: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          type: {
            type: 'string',
            enum: ['image', 'video'],
            example: 'image'
          },
          url: {
            type: 'string',
            format: 'uri',
            example: 'https://api.infliq.com/uploads/posts/image_123.jpg'
          },
          thumbnail: {
            type: 'string',
            format: 'uri',
            example: 'https://api.infliq.com/uploads/thumbnails/thumb_123.jpg'
          },
          width: {
            type: 'integer',
            example: 1080
          },
          height: {
            type: 'integer',
            example: 1080
          }
        }
      },
      Comment: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          user: {
            $ref: '#/components/schemas/User'
          },
          text: {
            type: 'string',
            example: 'Amazing shot! 📸'
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            example: '2024-01-15T10:30:00Z'
          },
          likes: {
            type: 'array',
            items: {
              $ref: '#/components/schemas/User'
            }
          }
        }
      },
      Chat: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          participants: {
            type: 'array',
            items: {
              $ref: '#/components/schemas/User'
            }
          },
          type: {
            type: 'string',
            enum: ['direct', 'group'],
            example: 'direct'
          },
          name: {
            type: 'string',
            example: 'Team Chat'
          },
          lastMessage: {
            type: 'object',
            properties: {
              text: {
                type: 'string',
                example: 'Hey, how are you?'
              },
              user: {
                $ref: '#/components/schemas/User'
              },
              createdAt: {
                type: 'string',
                format: 'date-time',
                example: '2024-01-15T10:30:00Z'
              }
            }
          },
          unreadCount: {
            type: 'integer',
            example: 3
          }
        }
      },
      Message: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          user: {
            $ref: '#/components/schemas/User'
          },
          text: {
            type: 'string',
            example: 'Hey, how are you doing?'
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            example: '2024-01-15T10:30:00Z'
          },
          isRead: {
            type: 'boolean',
            example: false
          }
        }
      },
      Notification: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            format: 'uuid',
            example: '123e4567-e89b-12d3-a456-426614174000'
          },
          type: {
            type: 'string',
            enum: ['like', 'comment', 'follow', 'mention', 'message', 'story_view'],
            example: 'like'
          },
          fromUser: {
            $ref: '#/components/schemas/User'
          },
          content: {
            type: 'string',
            example: 'John Doe liked your post'
          },
          createdAt: {
            type: 'string',
            format: 'date-time',
            example: '2024-01-15T10:30:00Z'
          },
          isRead: {
            type: 'boolean',
            example: false
          }
        }
      },
      Error: {
        type: 'object',
        properties: {
          success: {
            type: 'boolean',
            example: false
          },
          error: {
            type: 'string',
            example: 'User not found'
          },
          code: {
            type: 'string',
            example: 'USER_NOT_FOUND'
          },
          details: {
            type: 'object',
            example: {}
          }
        }
      },
      PaginatedResponse: {
        type: 'object',
        properties: {
          data: {
            type: 'array',
            items: {}
          },
          pagination: {
            type: 'object',
            properties: {
              page: {
                type: 'integer',
                example: 1
              },
              limit: {
                type: 'integer',
                example: 20
              },
              total: {
                type: 'integer',
                example: 150
              },
              totalPages: {
                type: 'integer',
                example: 8
              },
              hasNext: {
                type: 'boolean',
                example: true
              },
              hasPrev: {
                type: 'boolean',
                example: false
              }
            }
          }
        }
      }
    }
  },
  security: [
    {
      bearerAuth: []
    }
  ],
  tags: [
    {
      name: 'Authentication',
      description: 'User authentication and authorization'
    },
    {
      name: 'Users',
      description: 'User profile and management'
    },
    {
      name: 'Posts',
      description: 'Post creation, management, and interactions'
    },
    {
      name: 'Feed',
      description: 'Personalized feed and content discovery'
    },
    {
      name: 'Chat',
      description: 'Real-time messaging and chat management'
    },
    {
      name: 'Notifications',
      description: 'Push notifications and in-app notifications'
    },
    {
      name: 'Search',
      description: 'Search functionality for users, posts, and content'
    },
    {
      name: 'Media',
      description: 'Media upload, processing, and management'
    },
    {
      name: 'Analytics',
      description: 'Analytics and insights'
    }
  ]
};

module.exports = swaggerDefinition;
