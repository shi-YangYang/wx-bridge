import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    auth: { kind: 'admin' | 'bot'; tokenId?: string } | null;
  }
}
