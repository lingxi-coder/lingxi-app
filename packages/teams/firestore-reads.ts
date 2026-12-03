// Clients inject their own SDK instance so listeners and references share their app's cache.
export type FirestoreReads = Pick<typeof import('firebase/firestore'),
  | 'collection' | 'doc' | 'documentId' | 'endAt' | 'getDoc' | 'getDocFromCache' | 'getDocFromServer'
  | 'getDocs' | 'getDocsFromCache' | 'getDocsFromServer' | 'limit' | 'onSnapshot' | 'orderBy' | 'query' | 'startAt' | 'where'>;
