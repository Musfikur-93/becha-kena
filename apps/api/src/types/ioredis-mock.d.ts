declare module 'ioredis-mock' {
  interface RedisMockInstance {
    disconnect(): void;
  }
  const RedisMock: new (...args: unknown[]) => RedisMockInstance;
  export default RedisMock;
}
