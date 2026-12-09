import dns from 'node:dns';
import mongoose from 'mongoose';
import logger from './logger';

const DNS_FALLBACK_SERVERS = ['8.8.8.8', '8.8.4.4'];

function configureDnsFallback(): void {
  try {
    dns.setServers(DNS_FALLBACK_SERVERS);
  } catch (error) {
    logger.warn('⚠️ Unable to override DNS servers for MongoDB, continuing with platform defaults', error);
  }

  try {
    dns.setDefaultResultOrder?.('ipv4first');
  } catch (error) {
    logger.warn('⚠️ Unable to set IPv4-first DNS result order, continuing with platform defaults', error);
  }
}

configureDnsFallback();

let isConnected = false;

export async function connectMongo(
  uri: string,
  options: { dbName?: string; requireReplicaSet?: boolean } = {},
): Promise<typeof mongoose.connection> {
  if (!uri) {
    throw new Error('Missing MONGODB_URI');
  }

  if (isConnected) {
    return mongoose.connection;
  }

  mongoose.set('strictQuery', true);

  // Fix malformed URI if detected (common issue with duplicate appName parameter)
  let cleanUri = uri;
  if (uri.includes('appName=Cluster0w=majority')) {
    cleanUri = uri.replace(
      /appName=Cluster0w=majority&appName=Cluster0/,
      'appName=Cluster0'
    );
    logger.warn('⚠️ Detected malformed MongoDB URI, auto-fixing...');
  }

  try {
    const connectionOptions = {
      dbName: options.dbName || process.env.MONGODB_DB || 'extrahand',
      serverSelectionTimeoutMS: 20000,
      socketTimeoutMS: 60000,
      connectTimeoutMS: 20000,
      maxPoolSize: 10,
      minPoolSize: 2,
      family: 4 as const,
    };

    logger.info('🔌 Attempting to connect to MongoDB...');
    logger.info(`📊 Database: ${connectionOptions.dbName}`);

    await mongoose.connect(cleanUri, connectionOptions);

    if (options.requireReplicaSet) {
      const database = mongoose.connection.db;
      if (!database) {
        throw new Error('Test MongoDB connection did not expose a database handle.');
      }
      const topology = await database.admin().command({ hello: 1 });
      if (!topology.setName && topology.msg !== 'isdbgrid') {
        throw new Error('Test MongoDB must be a replica set or mongos to support transactions.');
      }
    }

    isConnected = true;

    logger.info('✅ MongoDB connected successfully');
    logger.info(
      `📊 Connected to database: ${
        mongoose.connection.db?.databaseName || connectionOptions.dbName
      }`
    );

    mongoose.connection.on('error', (err) => {
      logger.error('❌ MongoDB connection error:', err);
      isConnected = false;
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('⚠️ MongoDB disconnected');
      isConnected = false;
    });

    mongoose.connection.on('reconnected', () => {
      logger.info('✅ MongoDB reconnected');
      isConnected = true;
    });

    return mongoose.connection;
  } catch (error) {
    isConnected = false;
    if (mongoose.connection.readyState !== 0) {
      try {
        await mongoose.disconnect();
      } catch {
        // Preserve the original connection failure.
      }
    }
    logger.error('MongoDB connection failed; connection details redacted', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    throw new Error('MongoDB connection failed; verify database configuration and topology (details redacted).');
  }
}

export async function disconnectMongo(): Promise<void> {
  if (isConnected) {
    await mongoose.disconnect();
    isConnected = false;
    logger.info('✅ MongoDB disconnected');
  }
}

export function getConnectionStatus(): boolean {
  const readyState = mongoose.connection.readyState;
  const connected = isConnected && readyState === 1;

  if (!connected && readyState !== 0) {
    const states = [
      'disconnected',
      'connected',
      'connecting',
      'disconnecting',
    ];

    logger.warn(
      `⚠️ MongoDB connection state: ${
        states[readyState] || 'unknown'
      } (${readyState})`
    );
  }

  return connected;
}