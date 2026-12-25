export interface EnabledUser {
  id: string;
  email: string;
  name: string;
}

// backed by user-service's POST /internal/users/bulk (added alongside this service) -- one round
// trip for a session's whole participant list instead of N sequential per-user calls
export interface UserClient {
  getEnabledUsers(userIds: string[]): Promise<EnabledUser[]>;
  // display names of any users, setting on or off: transcripts label each speaker with one
  getNames(userIds: string[]): Promise<Map<string, string>>;
  // name plus the consent and age facts an answer clip needs
  getProfiles(userIds: string[]): Promise<UserProfile[]>;
}

export interface UserProfile {
  id: string;
  name: string;
  answerClipsEnabled: boolean;
  ageGroup: string | null;
}

function toProfile(u: BulkUserResponse): UserProfile {
  return { id: u.id, name: u.name, answerClipsEnabled: u.answerClipsEnabled === true, ageGroup: u.ageGroup ?? null };
}

const REQUEST_TIMEOUT_MS = 2000;

interface BulkUserResponse {
  id: string;
  email: string;
  name: string;
  aiNotesAndTranscriptsEnabled: boolean;
  answerClipsEnabled?: boolean;
  ageGroup?: string | null;
}

export class HttpUserClient implements UserClient {
  private baseUrl: string;
  private internalToken: string;

  constructor(baseUrl = process.env.USER_SERVICE_URL ?? "", internalToken = process.env.INTERNAL_SERVICE_TOKEN ?? "") {
    this.baseUrl = baseUrl;
    this.internalToken = internalToken;
  }

  async getEnabledUsers(userIds: string[]): Promise<EnabledUser[]> {
    return (await this.fetchBulk(userIds))
      .filter((u) => u.aiNotesAndTranscriptsEnabled)
      .map((u) => ({ id: u.id, email: u.email, name: u.name }));
  }

  async getNames(userIds: string[]): Promise<Map<string, string>> {
    return new Map((await this.fetchBulk(userIds)).map((u) => [u.id, u.name]));
  }

  async getProfiles(userIds: string[]): Promise<UserProfile[]> {
    return (await this.fetchBulk(userIds)).map(toProfile);
  }

  private async fetchBulk(userIds: string[]): Promise<BulkUserResponse[]> {
    if (userIds.length === 0) return [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const url = new URL("/internal/users/bulk", this.baseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Internal-Service-Token": this.internalToken,
        },
        body: JSON.stringify({ userIds }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`user service returned ${res.status} fetching bulk profiles`);
      }
      const body = (await res.json()) as { users: BulkUserResponse[] };
      return body.users;
    } finally {
      clearTimeout(timeout);
    }
  }
}

// test-only
export class FakeUserClient implements UserClient {
  private users = new Map<string, BulkUserResponse>();

  seed(user: BulkUserResponse): void {
    this.users.set(user.id, user);
  }

  async getEnabledUsers(userIds: string[]): Promise<EnabledUser[]> {
    return userIds
      .map((id) => this.users.get(id))
      .filter((u): u is BulkUserResponse => !!u && u.aiNotesAndTranscriptsEnabled)
      .map((u) => ({ id: u.id, email: u.email, name: u.name }));
  }

  async getNames(userIds: string[]): Promise<Map<string, string>> {
    const found = userIds.map((id) => this.users.get(id)).filter((u): u is BulkUserResponse => !!u);
    return new Map(found.map((u) => [u.id, u.name]));
  }

  async getProfiles(userIds: string[]): Promise<UserProfile[]> {
    return userIds.map((id) => this.users.get(id)).filter((u): u is BulkUserResponse => !!u).map(toProfile);
  }
}
