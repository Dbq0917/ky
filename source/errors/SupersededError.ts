import type {KyRequest} from '../types/request.js';
import {KyError} from './KyError.js';

/**
Error thrown when a request is superseded by a newer request using the same `session` name.
*/
export class SupersededError extends KyError {
	override name = 'SupersededError';
	request: KyRequest;
	session: string;

	constructor(request: Request, session: string) {
		super(`Request was superseded by a newer request in the "${session}" session: ${request.method} ${request.url}`);
		this.request = request;
		this.session = session;
	}
}
