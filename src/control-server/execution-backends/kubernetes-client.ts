import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { CoreV1Event, V1Job, V1OwnerReference, V1Pod, V1Secret } from '@kubernetes/client-node';
import { ControlError } from '../types.js';

/**
 * The part of the Kubernetes API the Kubernetes execution backend uses, in one namespace. The backend talks only to
 * this interface, so tests give it a fake cluster; `connectKubernetes` is the real one.
 */
export interface KubernetesClient {
  /** The namespace every object below lives in. */
  readonly namespace: string;
  createSecret(secret: V1Secret): Promise<void>;
  /** Merges `patch` into a Secret: new `stringData` values or owner references. */
  patchSecret(name: string, patch: { stringData?: Record<string, string>; ownerReferences?: V1OwnerReference[] }): Promise<void>;
  /** Deletes a Secret; one that is already gone is fine. */
  deleteSecret(name: string): Promise<void>;
  createJob(job: V1Job): Promise<V1Job>;
  listJobs(labelSelector: string): Promise<V1Job[]>;
  /** Deletes a Job and, in the background, its pods; one that is already gone is fine. */
  deleteJob(name: string): Promise<void>;
  listPods(labelSelector: string): Promise<V1Pod[]>;
  /**
   * At most `limit` events whose fields match `fieldSelector`, such as `involvedObject.kind=Pod,involvedObject.name=<pod>`;
   * for the workers screen (needs list on events). Kubernetes returns them in name order, which follows their creation.
   */
  listEvents(fieldSelector: string, limit: number): Promise<CoreV1Event[]>;
  /** The last `tailLines` lines a container wrote. */
  readLog(pod: string, container: string, tailLines: number): Promise<string>;
  /**
   * Follows a container's log with an RFC 3339 timestamp before each line, from `sinceTime` when given. `end` is called
   * once, when the container stopped writing or the connection broke. Returns a function that stops following.
   */
  followLog(pod: string, container: string, sinceTime: string | undefined, sink: LogSink): () => void;
}
export interface LogSink { data(text: string): void; end(error?: Error): void }

/** Where the backend connects: a kubeconfig context (else the current one, or the in-cluster account) and a namespace (else the context's, else `default`). */
export interface KubernetesConnection { context?: string; namespace?: string }

const notFound = (error: unknown): boolean => (error as { code?: number }).code === 404;
const ignoreMissing = (error: unknown): void => { if (!notFound(error)) throw error; };

/**
 * Connects to the cluster of the kubeconfig (KUBECONFIG, ~/.kube/config) or, inside a pod, of its service account.
 * `@kubernetes/client-node` is loaded only here, so a service that never runs Kubernetes workers does not load it.
 */
export async function connectKubernetes(connection: KubernetesConnection): Promise<KubernetesClient> {
  const k8s = await import('@kubernetes/client-node');
  const config = new k8s.KubeConfig();
  config.loadFromDefault();
  if (connection.context) {
    if (!config.getContextObject(connection.context)) throw new ControlError(`The kubeconfig has no context named ${connection.context}.`);
    config.setCurrentContext(connection.context);
  }
  const cluster = config.getCurrentCluster();
  if (!cluster) throw new ControlError('No Kubernetes cluster is configured: set KUBECONFIG, AIWS_CONTROL_K8S_CONTEXT or run the service inside the cluster.');
  const namespace = connection.namespace || config.getContextObject(config.getCurrentContext())?.namespace || 'default';
  const core = config.makeApiClient(k8s.CoreV1Api), batch = config.makeApiClient(k8s.BatchV1Api);
  const mergePatch = k8s.setHeaderOptions('Content-Type', k8s.PatchStrategy.MergePatch);
  const logRequest = async (pod: string, query: URLSearchParams): Promise<IncomingMessage> => {
    const url = new URL(`${cluster.server.replace(/\/$/, '')}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/log?${query}`);
    const options: RequestOptions & Record<string, unknown> = { method: 'GET', headers: {} };
    await config.applyToHTTPSOptions(options as Parameters<typeof config.applyToHTTPSOptions>[0]);
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, (response) => {
        if (response.statusCode === 200) { resolve(response); return; }
        let body = ''; response.setEncoding('utf8');
        response.on('data', (chunk: string) => { body = `${body}${chunk}`.slice(0, 2_000); });
        response.on('end', () => {
          let message = body; try { message = (JSON.parse(body) as { message?: string }).message ?? body; } catch { /* Not a Status object. */ }
          reject(Object.assign(new Error(`Kubernetes log request failed (${response.statusCode}): ${message}`), { code: response.statusCode }));
        });
      });
      request.on('error', reject); request.end();
    });
  };
  return {
    namespace,
    async createSecret(secret) { await core.createNamespacedSecret({ namespace, body: secret }); },
    async patchSecret(name, patch) {
      const { ownerReferences, ...body } = patch;
      await core.patchNamespacedSecret({ name, namespace, body: { ...body, ...(ownerReferences ? { metadata: { ownerReferences } } : {}) } }, mergePatch);
    },
    async deleteSecret(name) { await core.deleteNamespacedSecret({ name, namespace }).catch(ignoreMissing); },
    async createJob(job) { return await batch.createNamespacedJob({ namespace, body: job }); },
    async listJobs(labelSelector) { return (await batch.listNamespacedJob({ namespace, labelSelector })).items; },
    async deleteJob(name) { await batch.deleteNamespacedJob({ name, namespace, propagationPolicy: 'Background' }).catch(ignoreMissing); },
    async listPods(labelSelector) { return (await core.listNamespacedPod({ namespace, labelSelector })).items; },
    async listEvents(fieldSelector, limit) { return (await core.listNamespacedEvent({ namespace, fieldSelector, limit })).items; },
    async readLog(pod, container, tailLines) {
      const response = await logRequest(pod, new URLSearchParams({ container, tailLines: String(tailLines) }));
      let text = ''; response.setEncoding('utf8');
      for await (const chunk of response) text += chunk as string;
      return text;
    },
    followLog(pod, container, sinceTime, sink) {
      let stopped = false, response: IncomingMessage | undefined, ended = false;
      const end = (error?: Error): void => { if (ended) return; ended = true; if (!stopped) sink.end(error); };
      const query = new URLSearchParams({ container, follow: 'true', timestamps: 'true', ...(sinceTime ? { sinceTime } : {}) });
      void logRequest(pod, query).then((opened) => {
        response = opened;
        if (stopped) { opened.destroy(); return; }
        opened.setEncoding('utf8');
        opened.on('data', (chunk: string) => { if (!stopped) sink.data(chunk); });
        opened.on('end', () => end());
        opened.on('error', (error) => end(error));
        opened.on('close', () => end());
      }, (error: Error) => end(error));
      return () => { stopped = true; response?.destroy(); };
    },
  };
}
