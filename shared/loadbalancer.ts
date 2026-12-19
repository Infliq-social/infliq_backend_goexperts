import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';
import { createClient } from '@redis/client';
import cluster from 'cluster';
import os from 'os';

// Load balancing strategies
export enum LoadBalancingStrategy {
  ROUND_ROBIN = 'round_robin',
  LEAST_CONNECTIONS = 'least_connections',
  WEIGHTED_ROUND_ROBIN = 'weighted_round_robin',
  IP_HASH = 'ip_hash',
  LEAST_RESPONSE_TIME = 'least_response_time',
  CONSISTENT_HASH = 'consistent_hash'
}

// Server health status
export enum ServerStatus {
  HEALTHY = 'healthy',
  UNHEALTHY = 'unhealthy',
  DEGRADED = 'degraded',
  MAINTENANCE = 'maintenance'
}

// Server instance interface
interface ServerInstance {
  id: string;
  host: string;
  port: number;
  weight: number;
  status: ServerStatus;
  connections: number;
  responseTime: number;
  lastHealthCheck: Date;
  cpuUsage: number;
  memoryUsage: number;
  loadAverage: number;
}

// Load balancer configuration
interface LoadBalancerConfig {
  strategy: LoadBalancingStrategy;
  healthCheckInterval: number;
  healthCheckTimeout: number;
  maxRetries: number;
  retryDelay: number;
  circuitBreakerThreshold: number;
  circuitBreakerTimeout: number;
  autoScaling: {
    enabled: boolean;
    minInstances: number;
    maxInstances: number;
    scaleUpThreshold: number;
    scaleDownThreshold: number;
    cooldownPeriod: number;
  };
}

// Circuit breaker state
enum CircuitBreakerState {
  CLOSED = 'closed',
  OPEN = 'open',
  HALF_OPEN = 'half_open'
}

class LoadBalancer {
  private redis: Redis;
  private servers: Map<string, ServerInstance> = new Map();
  private currentIndex: number = 0;
  private config: LoadBalancerConfig;
  private circuitBreakers: Map<string, { state: CircuitBreakerState; failures: number; lastFailure: Date }> = new Map();
  private healthCheckInterval: NodeJS.Timeout | null = null;
  private metrics: Map<string, any> = new Map();

  constructor(redis: Redis) {
    this.redis = redis;
    this.config = {
      strategy: LoadBalancingStrategy.ROUND_ROBIN,
      healthCheckInterval: 30000, // 30 seconds
      healthCheckTimeout: 5000,   // 5 seconds
      maxRetries: 3,
      retryDelay: 1000,
      circuitBreakerThreshold: 5,
      circuitBreakerTimeout: 60000, // 1 minute
      autoScaling: {
        enabled: true,
        minInstances: 2,
        maxInstances: 10,
        scaleUpThreshold: 0.8,
        scaleDownThreshold: 0.3,
        cooldownPeriod: 300000 // 5 minutes
      }
    };

    this.initializeLoadBalancer();
  }

  private async initializeLoadBalancer(): Promise<void> {
    // Load server instances from Redis
    await this.loadServerInstances();
    
    // Start health checking
    this.startHealthChecking();
    
    // Start auto-scaling if enabled
    if (this.config.autoScaling.enabled) {
      this.startAutoScaling();
    }
    
    // Start metrics collection
    this.startMetricsCollection();
  }

  // Add server instance
  async addServer(server: Omit<ServerInstance, 'id' | 'status' | 'connections' | 'responseTime' | 'lastHealthCheck' | 'cpuUsage' | 'memoryUsage' | 'loadAverage'>): Promise<string> {
    const id = this.generateServerId();
    const serverInstance: ServerInstance = {
      id,
      ...server,
      status: ServerStatus.HEALTHY,
      connections: 0,
      responseTime: 0,
      lastHealthCheck: new Date(),
      cpuUsage: 0,
      memoryUsage: 0,
      loadAverage: 0
    };

    this.servers.set(id, serverInstance);
    await this.saveServerInstances();
    
    console.log(`Added server instance: ${id} (${server.host}:${server.port})`);
    return id;
  }

  // Remove server instance
  async removeServer(serverId: string): Promise<void> {
    if (this.servers.has(serverId)) {
      this.servers.delete(serverId);
      await this.saveServerInstances();
      console.log(`Removed server instance: ${serverId}`);
    }
  }

  // Update server weight
  async updateServerWeight(serverId: string, weight: number): Promise<void> {
    const server = this.servers.get(serverId);
    if (server) {
      server.weight = weight;
      await this.saveServerInstances();
    }
  }

  // Get next server based on strategy
  getNextServer(req: Request): ServerInstance | null {
    const healthyServers = Array.from(this.servers.values())
      .filter(server => server.status === ServerStatus.HEALTHY);

    if (healthyServers.length === 0) {
      return null;
    }

    switch (this.config.strategy) {
      case LoadBalancingStrategy.ROUND_ROBIN:
        return this.roundRobinSelection(healthyServers);
      case LoadBalancingStrategy.LEAST_CONNECTIONS:
        return this.leastConnectionsSelection(healthyServers);
      case LoadBalancingStrategy.WEIGHTED_ROUND_ROBIN:
        return this.weightedRoundRobinSelection(healthyServers);
      case LoadBalancingStrategy.IP_HASH:
        return this.ipHashSelection(healthyServers, req);
      case LoadBalancingStrategy.LEAST_RESPONSE_TIME:
        return this.leastResponseTimeSelection(healthyServers);
      case LoadBalancingStrategy.CONSISTENT_HASH:
        return this.consistentHashSelection(healthyServers, req);
      default:
        return this.roundRobinSelection(healthyServers);
    }
  }

  // Round robin selection
  private roundRobinSelection(servers: ServerInstance[]): ServerInstance {
    const server = servers[this.currentIndex % servers.length];
    this.currentIndex = (this.currentIndex + 1) % servers.length;
    return server;
  }

  // Least connections selection
  private leastConnectionsSelection(servers: ServerInstance[]): ServerInstance {
    return servers.reduce((min, server) => 
      server.connections < min.connections ? server : min
    );
  }

  // Weighted round robin selection
  private weightedRoundRobinSelection(servers: ServerInstance[]): ServerInstance {
    const totalWeight = servers.reduce((sum, server) => sum + server.weight, 0);
    let random = Math.random() * totalWeight;
    
    for (const server of servers) {
      random -= server.weight;
      if (random <= 0) {
        return server;
      }
    }
    
    return servers[0];
  }

  // IP hash selection
  private ipHashSelection(servers: ServerInstance[], req: Request): ServerInstance {
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    const hash = this.hashString(ip);
    return servers[hash % servers.length];
  }

  // Least response time selection
  private leastResponseTimeSelection(servers: ServerInstance[]): ServerInstance {
    return servers.reduce((min, server) => 
      server.responseTime < min.responseTime ? server : min
    );
  }

  // Consistent hash selection
  private consistentHashSelection(servers: ServerInstance[], req: Request): ServerInstance {
    const key = req.url + (req.ip || 'unknown');
    const hash = this.hashString(key);
    
    // Simple consistent hash implementation
    const sortedServers = servers.sort((a, b) => 
      this.hashString(a.id) - this.hashString(b.id)
    );
    
    for (const server of sortedServers) {
      if (this.hashString(server.id) >= hash) {
        return server;
      }
    }
    
    return sortedServers[0];
  }

  // Health checking
  private startHealthChecking(): void {
    this.healthCheckInterval = setInterval(async () => {
      await this.performHealthChecks();
    }, this.config.healthCheckInterval);
  }

  private async performHealthChecks(): Promise<void> {
    const healthCheckPromises = Array.from(this.servers.values()).map(server => 
      this.checkServerHealth(server)
    );

    await Promise.allSettled(healthCheckPromises);
  }

  private async checkServerHealth(server: ServerInstance): Promise<void> {
    try {
      const startTime = Date.now();
      
      const response = await fetch(`http://${server.host}:${server.port}/health`, {
        method: 'GET',
        timeout: this.config.healthCheckTimeout
      });

      const responseTime = Date.now() - startTime;
      
      if (response.ok) {
        server.status = ServerStatus.HEALTHY;
        server.responseTime = responseTime;
        server.lastHealthCheck = new Date();
        
        // Reset circuit breaker
        this.resetCircuitBreaker(server.id);
      } else {
        server.status = ServerStatus.UNHEALTHY;
        this.recordFailure(server.id);
      }
    } catch (error) {
      server.status = ServerStatus.UNHEALTHY;
      server.lastHealthCheck = new Date();
      this.recordFailure(server.id);
    }
  }

  // Circuit breaker implementation
  private recordFailure(serverId: string): void {
    const breaker = this.circuitBreakers.get(serverId) || {
      state: CircuitBreakerState.CLOSED,
      failures: 0,
      lastFailure: new Date()
    };

    breaker.failures++;
    breaker.lastFailure = new Date();

    if (breaker.failures >= this.config.circuitBreakerThreshold) {
      breaker.state = CircuitBreakerState.OPEN;
      console.log(`Circuit breaker opened for server ${serverId}`);
    }

    this.circuitBreakers.set(serverId, breaker);
  }

  private resetCircuitBreaker(serverId: string): void {
    const breaker = this.circuitBreakers.get(serverId);
    if (breaker) {
      breaker.state = CircuitBreakerState.CLOSED;
      breaker.failures = 0;
      this.circuitBreakers.set(serverId, breaker);
    }
  }

  private isCircuitBreakerOpen(serverId: string): boolean {
    const breaker = this.circuitBreakers.get(serverId);
    if (!breaker) return false;

    if (breaker.state === CircuitBreakerState.OPEN) {
      const timeSinceLastFailure = Date.now() - breaker.lastFailure.getTime();
      if (timeSinceLastFailure > this.config.circuitBreakerTimeout) {
        breaker.state = CircuitBreakerState.HALF_OPEN;
        return false;
      }
      return true;
    }

    return false;
  }

  // Auto-scaling
  private startAutoScaling(): void {
    setInterval(async () => {
      await this.checkAutoScaling();
    }, 60000); // Check every minute
  }

  private async checkAutoScaling(): Promise<void> {
    if (!this.config.autoScaling.enabled) return;

    const metrics = await this.getSystemMetrics();
    const currentInstances = this.servers.size;

    // Scale up if load is high
    if (metrics.loadAverage > this.config.autoScaling.scaleUpThreshold && 
        currentInstances < this.config.autoScaling.maxInstances) {
      await this.scaleUp();
    }

    // Scale down if load is low
    if (metrics.loadAverage < this.config.autoScaling.scaleDownThreshold && 
        currentInstances > this.config.autoScaling.minInstances) {
      await this.scaleDown();
    }
  }

  private async scaleUp(): Promise<void> {
    console.log('Scaling up: Adding new server instance');
    
    // In a real implementation, this would:
    // 1. Create a new server instance (Docker container, VM, etc.)
    // 2. Wait for it to be ready
    // 3. Add it to the load balancer
    
    const newServer = {
      host: `server-${Date.now()}`,
      port: 3000,
      weight: 1
    };

    await this.addServer(newServer);
  }

  private async scaleDown(): Promise<void> {
    console.log('Scaling down: Removing server instance');
    
    // Find least loaded server
    const servers = Array.from(this.servers.values());
    const leastLoaded = servers.reduce((min, server) => 
      server.connections < min.connections ? server : min
    );

    if (leastLoaded) {
      await this.removeServer(leastLoaded.id);
    }
  }

  // Metrics collection
  private startMetricsCollection(): void {
    setInterval(async () => {
      await this.collectMetrics();
    }, 10000); // Collect every 10 seconds
  }

  private async collectMetrics(): Promise<void> {
    const metrics = {
      timestamp: new Date(),
      totalServers: this.servers.size,
      healthyServers: Array.from(this.servers.values()).filter(s => s.status === ServerStatus.HEALTHY).length,
      totalConnections: Array.from(this.servers.values()).reduce((sum, s) => sum + s.connections, 0),
      averageResponseTime: this.calculateAverageResponseTime(),
      loadAverage: await this.getSystemLoadAverage(),
      memoryUsage: process.memoryUsage(),
      cpuUsage: await this.getCPUUsage()
    };

    this.metrics.set(metrics.timestamp.toISOString(), metrics);
    
    // Store in Redis for external monitoring
    await this.redis.setex(
      `loadbalancer:metrics:${metrics.timestamp.toISOString()}`,
      3600, // 1 hour TTL
      JSON.stringify(metrics)
    );
  }

  private calculateAverageResponseTime(): number {
    const healthyServers = Array.from(this.servers.values())
      .filter(s => s.status === ServerStatus.HEALTHY);
    
    if (healthyServers.length === 0) return 0;
    
    const totalResponseTime = healthyServers.reduce((sum, s) => sum + s.responseTime, 0);
    return totalResponseTime / healthyServers.length;
  }

  private async getSystemLoadAverage(): Promise<number> {
    return new Promise((resolve) => {
      const loadAvg = os.loadavg();
      resolve(loadAvg[0]); // 1-minute load average
    });
  }

  private async getCPUUsage(): Promise<number> {
    return new Promise((resolve) => {
      const cpus = os.cpus();
      let totalIdle = 0;
      let totalTick = 0;

      cpus.forEach(cpu => {
        for (const type in cpu.times) {
          totalTick += cpu.times[type];
        }
        totalIdle += cpu.times.idle;
      });

      const idle = totalIdle / cpus.length;
      const total = totalTick / cpus.length;
      const usage = 100 - ~~(100 * idle / total);
      
      resolve(usage);
    });
  }

  private async getSystemMetrics(): Promise<any> {
    return {
      loadAverage: await this.getSystemLoadAverage(),
      cpuUsage: await this.getCPUUsage(),
      memoryUsage: process.memoryUsage(),
      totalServers: this.servers.size,
      healthyServers: Array.from(this.servers.values()).filter(s => s.status === ServerStatus.HEALTHY).length
    };
  }

  // Utility methods
  private hashString(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash);
  }

  private generateServerId(): string {
    return `server_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  private async loadServerInstances(): Promise<void> {
    try {
      const instances = await this.redis.get('loadbalancer:servers');
      if (instances) {
        const serverData = JSON.parse(instances);
        serverData.forEach((data: any) => {
          this.servers.set(data.id, data);
        });
      }
    } catch (error) {
      console.error('Failed to load server instances:', error);
    }
  }

  private async saveServerInstances(): Promise<void> {
    try {
      const instances = Array.from(this.servers.values());
      await this.redis.set('loadbalancer:servers', JSON.stringify(instances));
    } catch (error) {
      console.error('Failed to save server instances:', error);
    }
  }

  // Public methods
  async getMetrics(): Promise<any[]> {
    return Array.from(this.metrics.values());
  }

  async getServerStatus(): Promise<ServerInstance[]> {
    return Array.from(this.servers.values());
  }

  async updateConfig(newConfig: Partial<LoadBalancerConfig>): Promise<void> {
    this.config = { ...this.config, ...newConfig };
    
    // Restart health checking if interval changed
    if (newConfig.healthCheckInterval) {
      if (this.healthCheckInterval) {
        clearInterval(this.healthCheckInterval);
      }
      this.startHealthChecking();
    }
  }

  // Middleware for load balancing
  loadBalanceMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const server = this.getNextServer(req);
      
      if (!server) {
        return res.status(503).json({
          error: 'No healthy servers available',
          code: 'NO_SERVERS_AVAILABLE'
        });
      }

      // Check circuit breaker
      if (this.isCircuitBreakerOpen(server.id)) {
        return res.status(503).json({
          error: 'Server temporarily unavailable',
          code: 'SERVER_UNAVAILABLE'
        });
      }

      // Increment connection count
      server.connections++;

      // Add server info to request
      req.loadBalancer = {
        serverId: server.id,
        serverHost: server.host,
        serverPort: server.port
      };

      // Decrement connection count when response finishes
      res.on('finish', () => {
        server.connections--;
      });

      next();
    };
  }

  // Graceful shutdown
  async shutdown(): Promise<void> {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
    }
    
    await this.redis.quit();
    console.log('Load balancer shutdown complete');
  }
}

export default LoadBalancer;
