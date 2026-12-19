import { Request, Response, NextFunction } from 'express';

// Permission types
export enum Permission {
  // User permissions
  USER_READ = 'user:read',
  USER_WRITE = 'user:write',
  USER_DELETE = 'user:delete',
  USER_ADMIN = 'user:admin',

  // Post permissions
  POST_READ = 'post:read',
  POST_CREATE = 'post:create',
  POST_UPDATE = 'post:update',
  POST_DELETE = 'post:delete',
  POST_MODERATE = 'post:moderate',

  // Comment permissions
  COMMENT_READ = 'comment:read',
  COMMENT_CREATE = 'comment:create',
  COMMENT_UPDATE = 'comment:update',
  COMMENT_DELETE = 'comment:delete',
  COMMENT_MODERATE = 'comment:moderate',

  // Chat permissions
  CHAT_READ = 'chat:read',
  CHAT_CREATE = 'chat:create',
  CHAT_UPDATE = 'chat:update',
  CHAT_DELETE = 'chat:delete',

  // Notification permissions
  NOTIFICATION_READ = 'notification:read',
  NOTIFICATION_CREATE = 'notification:create',
  NOTIFICATION_UPDATE = 'notification:update',
  NOTIFICATION_DELETE = 'notification:delete',

  // Analytics permissions
  ANALYTICS_READ = 'analytics:read',
  ANALYTICS_WRITE = 'analytics:write',

  // Admin permissions
  ADMIN_ALL = 'admin:all',
  MODERATOR_ALL = 'moderator:all'
}

// Role definitions
export enum Role {
  USER = 'user',
  MODERATOR = 'moderator',
  ADMIN = 'admin',
  SUPER_ADMIN = 'super_admin'
}

// Role-Permission mapping
const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  [Role.USER]: [
    Permission.USER_READ,
    Permission.POST_READ,
    Permission.POST_CREATE,
    Permission.POST_UPDATE,
    Permission.POST_DELETE,
    Permission.COMMENT_READ,
    Permission.COMMENT_CREATE,
    Permission.COMMENT_UPDATE,
    Permission.COMMENT_DELETE,
    Permission.CHAT_READ,
    Permission.CHAT_CREATE,
    Permission.CHAT_UPDATE,
    Permission.CHAT_DELETE,
    Permission.NOTIFICATION_READ,
    Permission.NOTIFICATION_UPDATE
  ],
  [Role.MODERATOR]: [
    ...ROLE_PERMISSIONS[Role.USER],
    Permission.POST_MODERATE,
    Permission.COMMENT_MODERATE,
    Permission.MODERATOR_ALL
  ],
  [Role.ADMIN]: [
    ...ROLE_PERMISSIONS[Role.MODERATOR],
    Permission.USER_ADMIN,
    Permission.ANALYTICS_READ,
    Permission.ANALYTICS_WRITE,
    Permission.ADMIN_ALL
  ],
  [Role.SUPER_ADMIN]: [
    ...Object.values(Permission)
  ]
};

// Resource ownership check
export interface ResourceOwner {
  userId: string;
  resourceId: string;
}

class RBACService {
  // Check if user has specific permission
  hasPermission(userPermissions: Permission[], requiredPermission: Permission): boolean {
    return userPermissions.includes(requiredPermission) || 
           userPermissions.includes(Permission.ADMIN_ALL) ||
           userPermissions.includes(Permission.MODERATOR_ALL);
  }

  // Check if user has any of the required permissions
  hasAnyPermission(userPermissions: Permission[], requiredPermissions: Permission[]): boolean {
    return requiredPermissions.some(permission => 
      this.hasPermission(userPermissions, permission)
    );
  }

  // Check if user has all required permissions
  hasAllPermissions(userPermissions: Permission[], requiredPermissions: Permission[]): boolean {
    return requiredPermissions.every(permission => 
      this.hasPermission(userPermissions, permission)
    );
  }

  // Get permissions for a role
  getRolePermissions(role: Role): Permission[] {
    return ROLE_PERMISSIONS[role] || [];
  }

  // Check resource ownership
  isResourceOwner(userId: string, resourceOwnerId: string): boolean {
    return userId === resourceOwnerId;
  }

  // Check if user can access resource (ownership or admin)
  canAccessResource(
    userId: string, 
    userPermissions: Permission[], 
    resourceOwnerId: string
  ): boolean {
    return this.isResourceOwner(userId, resourceOwnerId) || 
           this.hasPermission(userPermissions, Permission.ADMIN_ALL);
  }

  // Validate role hierarchy
  canManageRole(userRole: Role, targetRole: Role): boolean {
    const roleHierarchy = {
      [Role.SUPER_ADMIN]: [Role.ADMIN, Role.MODERATOR, Role.USER],
      [Role.ADMIN]: [Role.MODERATOR, Role.USER],
      [Role.MODERATOR]: [Role.USER],
      [Role.USER]: []
    };

    return roleHierarchy[userRole]?.includes(targetRole) || false;
  }

  // Check if user can perform action on resource
  canPerformAction(
    userId: string,
    userPermissions: Permission[],
    action: Permission,
    resourceOwnerId?: string
  ): boolean {
    // Check basic permission
    if (!this.hasPermission(userPermissions, action)) {
      return false;
    }

    // If resource ownership is specified, check ownership or admin rights
    if (resourceOwnerId) {
      return this.canAccessResource(userId, userPermissions, resourceOwnerId);
    }

    return true;
  }
}

// Middleware for permission checking
export const requirePermission = (permission: Permission) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const rbacService = new RBACService();
    
    if (!rbacService.hasPermission(user.permissions, permission)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        code: 'INSUFFICIENT_PERMISSIONS',
        required: permission
      });
    }

    next();
  };
};

// Middleware for multiple permissions (any)
export const requireAnyPermission = (permissions: Permission[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const rbacService = new RBACService();
    
    if (!rbacService.hasAnyPermission(user.permissions, permissions)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        code: 'INSUFFICIENT_PERMISSIONS',
        required: permissions
      });
    }

    next();
  };
};

// Middleware for multiple permissions (all)
export const requireAllPermissions = (permissions: Permission[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const rbacService = new RBACService();
    
    if (!rbacService.hasAllPermissions(user.permissions, permissions)) {
      return res.status(403).json({
        error: 'Insufficient permissions',
        code: 'INSUFFICIENT_PERMISSIONS',
        required: permissions
      });
    }

    next();
  };
};

// Middleware for resource ownership
export const requireOwnership = (getResourceOwnerId: (req: Request) => string) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const resourceOwnerId = getResourceOwnerId(req);
    const rbacService = new RBACService();
    
    if (!rbacService.canAccessResource(user.id, user.permissions, resourceOwnerId)) {
      return res.status(403).json({
        error: 'Access denied',
        code: 'ACCESS_DENIED',
        message: 'You can only access your own resources'
      });
    }

    next();
  };
};

// Middleware for role management
export const requireRoleManagement = (getTargetRole: (req: Request) => Role) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    
    if (!user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    const targetRole = getTargetRole(req);
    const rbacService = new RBACService();
    
    if (!rbacService.canManageRole(user.role as Role, targetRole)) {
      return res.status(403).json({
        error: 'Cannot manage this role',
        code: 'ROLE_MANAGEMENT_DENIED',
        message: 'You cannot assign or modify this role'
      });
    }

    next();
  };
};

// Middleware for admin only
export const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  const user = req.user;
  
  if (!user) {
    return res.status(401).json({
      error: 'Authentication required',
      code: 'AUTH_REQUIRED'
    });
  }

  const rbacService = new RBACService();
  
  if (!rbacService.hasPermission(user.permissions, Permission.ADMIN_ALL)) {
    return res.status(403).json({
      error: 'Admin access required',
      code: 'ADMIN_REQUIRED'
    });
  }

  next();
};

// Middleware for moderator or admin
export const requireModerator = (req: Request, res: Response, next: NextFunction) => {
  const user = req.user;
  
  if (!user) {
    return res.status(401).json({
      error: 'Authentication required',
      code: 'AUTH_REQUIRED'
    });
  }

  const rbacService = new RBACService();
  
  if (!rbacService.hasAnyPermission(user.permissions, [
    Permission.MODERATOR_ALL,
    Permission.ADMIN_ALL
  ])) {
    return res.status(403).json({
      error: 'Moderator access required',
      code: 'MODERATOR_REQUIRED'
    });
  }

  next();
};

// Utility function to check permissions in controllers
export const checkPermission = (
  userPermissions: Permission[],
  requiredPermission: Permission,
  resourceOwnerId?: string,
  userId?: string
): boolean => {
  const rbacService = new RBACService();
  
  if (!rbacService.hasPermission(userPermissions, requiredPermission)) {
    return false;
  }

  if (resourceOwnerId && userId) {
    return rbacService.canAccessResource(userId, userPermissions, resourceOwnerId);
  }

  return true;
};

export default RBACService;
