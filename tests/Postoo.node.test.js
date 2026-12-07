const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
	Postoo,
	getPostooErrorDetails,
	getPostooErrorMessage,
} = require('../dist/nodes/Postoo/Postoo.node.js');

function createNodeContext(parameters, request, continueOnFail = false, nodeOverrides = {}) {
	return {
		getInputData: () => [{ json: { sourceId: 'source-1' } }],
		getCredentials: async () => ({ baseUrl: 'https://postoo.example/api/v1' }),
		getNodeParameter: (name, _itemIndex, fallback) => parameters[name] ?? fallback,
		getNode: () => ({
			parameters: {},
			type: 'n8n-nodes-postoo.postoo',
			typeVersion: 1,
			position: [0, 0],
			name: 'Postoo',
			...nodeOverrides,
		}),
		continueOnFail: () => continueOnFail,
		isToolExecution: () => false,
		helpers: {
			httpRequestWithAuthentication: request,
		},
	};
}

test('extracts structured Postoo errors from HTTP response bodies', () => {
	assert.deepEqual(
		getPostooErrorDetails({
			response: {
				body: JSON.stringify({
					error: {
						code: 'account_not_found',
						message: 'Localized upstream message',
						requestId: 'request-123',
					},
				}),
			},
		}),
		{ code: 'account_not_found', requestId: 'request-123' },
	);
});

test('maps stable Postoo error codes to English messages', () => {
	assert.equal(
		getPostooErrorMessage('account_disconnected'),
		'The selected social account is disconnected. Reconnect it in Postoo.',
	);
	assert.equal(
		getPostooErrorMessage('publish_failed_unknown'),
		'Postoo cannot confirm whether the post was published. Do not retry automatically. Check the destination account at the social provider before any manual retry.',
	);
	assert.equal(getPostooErrorMessage('new_error_code'), 'Postoo returned an error.');
});

test('explains the Reel key requirement and server compatibility', () => {
	const property = new Postoo().description.properties.find(
		(candidate) => candidate.name === 'idempotencyKey',
	);

	assert.match(property.description, /Required for Reels/);
	assert.match(property.description, /depends on the Postoo server version/);
	assert.doesNotMatch(property.description, /return the original post/);
});

test('blocks publish before the provider call when Retry On Fail is enabled', async () => {
	let requestCalls = 0;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			requestCalls += 1;
		},
		false,
		{ retryOnFail: true },
	);

	await assert.rejects(
		() => new Postoo().execute.call(context),
		/Disable "Retry On Fail" for Postoo publish operations/,
	);
	assert.equal(requestCalls, 0);
});

test('blocks publish before the provider call when executed as an AI Agent tool', async () => {
	let requestCalls = 0;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			requestCalls += 1;
		},
	);
	context.isToolExecution = () => true;

	await assert.rejects(() => new Postoo().execute.call(context), /cannot run as an AI Agent tool/);
	assert.equal(requestCalls, 0);
});

test('blocks multi-item publish before any provider call unless per-item errors are preserved', async () => {
	let requestCalls = 0;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			requestCalls += 1;
		},
	);
	context.getInputData = () => [
		{ json: { sourceId: 'source-1' } },
		{ json: { sourceId: 'source-2' } },
	];

	await assert.rejects(
		() => new Postoo().execute.call(context),
		/continue with per-item output before publishing multiple input items/,
	);
	assert.equal(requestCalls, 0);
});

test('preserves each result when multi-item publish continues on error', async () => {
	let requestCalls = 0;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			requestCalls += 1;
			if (requestCalls === 1) {
				return {
					data: {
						externalPostId: 'external-1',
						platform: 'linkedin',
						status: 'published',
					},
				};
			}
			throw {
				response: {
					body: { error: { code: 'account_not_found', requestId: 'request-2' } },
				},
			};
		},
		true,
	);
	context.getInputData = () => [
		{ json: { sourceId: 'source-1' } },
		{ json: { sourceId: 'source-2' } },
	];

	const output = await new Postoo().execute.call(context);

	assert.equal(requestCalls, 2);
	assert.equal(output[0][0].json.externalPostId, 'external-1');
	assert.deepEqual(output[0][0].pairedItem, { item: 0 });
	assert.deepEqual(output[0][1], {
		json: {
			error: 'account_not_found',
			message: 'The selected social account was not found.',
			requestId: 'request-2',
		},
		pairedItem: { item: 1 },
	});
});

test('publishes with authenticated helper, media, idempotency, and item pairing', async () => {
	const calls = [];
	const request = async function request(credentialType, options) {
		calls.push({ credentialType, options, context: this });
		return {
			data: {
				externalPostId: 'external-1',
				platform: 'linkedin',
				status: 'published',
			},
		};
	};
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: ' https://example.com/image.jpg ',
			idempotencyKey: ' source-1-linkedin ',
		},
		request,
	);

	const output = await new Postoo().execute.call(context);

	assert.deepEqual(output, [
		[
			{
				json: {
					externalPostId: 'external-1',
					platform: 'linkedin',
					status: 'published',
				},
				pairedItem: { item: 0 },
			},
		],
	]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].credentialType, 'postooApi');
	assert.equal(calls[0].context, context);
	assert.deepEqual(calls[0].options.body, {
		socialAccountId: 'account-1',
		content: 'A test post',
		mediaUrls: ['https://example.com/image.jpg'],
	});
	assert.deepEqual(calls[0].options.headers, {
		'Idempotency-Key': 'source-1-linkedin',
	});
	assert.equal(calls[0].options.headers.Authorization, undefined);
});

test('omits optional publish fields when they are empty', async () => {
	let requestOptions;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'Text only',
			mediaUrl: ' ',
			idempotencyKey: '',
		},
		async function request(_credentialType, options) {
			requestOptions = options;
			return { data: { externalPostId: 'external-2', platform: 'facebook', status: 'published' } };
		},
	);

	await new Postoo().execute.call(context);

	assert.deepEqual(requestOptions.body, {
		socialAccountId: 'account-1',
		content: 'Text only',
	});
	assert.deepEqual(requestOptions.headers, {});
});

test('returns a safe English error when continue-on-fail is enabled', async () => {
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'missing-account',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			throw {
				response: {
					body: {
						error: {
							code: 'account_not_found',
							message: 'Localized upstream message',
							requestId: 'request-456',
						},
					},
				},
			};
		},
		true,
	);

	const output = await new Postoo().execute.call(context);

	assert.deepEqual(output, [
		[
			{
				json: {
					error: 'account_not_found',
					message: 'The selected social account was not found.',
					requestId: 'request-456',
				},
				pairedItem: { item: 0 },
			},
		],
	]);
});

test('treats an unstructured publish transport failure as an unknown outcome', async () => {
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			throw new Error('socket reset');
		},
	);

	await assert.rejects(
		() => new Postoo().execute.call(context),
		(error) => {
			assert.equal(
				error.message,
				'Postoo cannot confirm whether the post was published. Do not retry automatically. Check the destination account at the social provider before any manual retry.',
			);
			assert.match(error.description, /Postoo error code: publish_failed_unknown/);
			return true;
		},
	);
});

test('returns the unknown-outcome code for an unstructured publish failure with continue-on-fail', async () => {
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			throw new Error('socket reset');
		},
		true,
	);

	const output = await new Postoo().execute.call(context);

	assert.deepEqual(output, [
		[
			{
				json: {
					error: 'publish_failed_unknown',
					message:
						'Postoo cannot confirm whether the post was published. Do not retry automatically. Check the destination account at the social provider before any manual retry.',
				},
				pairedItem: { item: 0 },
			},
		],
	]);
});

test('treats an unrecognized structured publish error as an unknown outcome', async () => {
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: '',
			idempotencyKey: '',
		},
		async function request() {
			throw {
				response: {
					body: {
						error: {
							code: 'unexpected_internal_error',
							requestId: 'request-unknown',
						},
					},
				},
			};
		},
		true,
	);

	const output = await new Postoo().execute.call(context);

	assert.deepEqual(output, [
		[
			{
				json: {
					error: 'publish_failed_unknown',
					message:
						'Postoo cannot confirm whether the post was published. Do not retry automatically. Check the destination account at the social provider before any manual retry.',
					requestId: 'request-unknown',
					providerCode: 'unexpected_internal_error',
				},
				pairedItem: { item: 0 },
			},
		],
	]);
});

test('treats malformed publish success responses as unknown outcomes', async () => {
	const malformedResponses = [
		{},
		{ data: {} },
		{ data: { externalPostId: '', platform: 'linkedin', status: 'published' } },
		{ data: { externalPostId: 'external-1', platform: '', status: 'published' } },
		{ data: { externalPostId: 'external-1', platform: 'linkedin', status: 'unknown' } },
	];

	for (const response of malformedResponses) {
		const context = createNodeContext(
			{
				resource: 'post',
				operation: 'publish',
				socialAccountId: 'account-1',
				content: 'A test post',
				mediaUrl: '',
				idempotencyKey: '',
			},
			async function request() {
				return response;
			},
		);

		await assert.rejects(
			() => new Postoo().execute.call(context),
			(error) => {
				assert.equal(
					error.message,
					'Postoo cannot confirm whether the post was published. Do not retry automatically. Check the destination account at the social provider before any manual retry.',
				);
				assert.match(error.description, /Postoo error code: publish_failed_unknown/);
				return true;
			},
		);
	}
});

test('does not report an unknown publication when local preparation fails before the request', async () => {
	let requestCalls = 0;
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'A test post',
			mediaUrl: 42,
			idempotencyKey: '',
		},
		async function request() {
			requestCalls += 1;
		},
	);

	await assert.rejects(
		() => new Postoo().execute.call(context),
		(error) => {
			assert.equal(error.message, 'The Postoo API request failed.');
			assert.doesNotMatch(error.description, /publish_failed_unknown/);
			return true;
		},
	);
	assert.equal(requestCalls, 0);
});

test('lists connected accounts and preserves the source item link', async () => {
	const context = createNodeContext(
		{ resource: 'account', operation: 'list' },
		async function request() {
			return {
				data: {
					items: [
						{
							id: 'account-1',
							platform: 'linkedin',
							accountName: 'Postoo',
							provider: 'linkedin',
							externalAccountId: 'external-account-1',
							status: 'active',
						},
					],
				},
			};
		},
	);

	const output = await new Postoo().execute.call(context);

	assert.equal(output[0][0].json.id, 'account-1');
	assert.deepEqual(output[0][0].pairedItem, { item: 0 });
});

test('submits a Reel and preserves the pending operation without an external post ID', async () => {
	const pending = {
		status: 'processing',
		platform: 'instagram',
		publishId: 'publish-123',
		externalPostId: null,
	};
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'account-1',
			content: 'Test Reel',
			mediaType: 'reel',
			mediaUrl: 'https://cdn.example/reel.mp4',
			idempotencyKey: 'reel-123',
		},
		async (_credential, request) => {
			assert.equal(request.method, 'POST');
			assert.equal(request.url, '/publish');
			assert.equal(request.headers['Idempotency-Key'], 'reel-123');
			assert.deepEqual(request.body, {
				socialAccountId: 'account-1',
				content: 'Test Reel',
				mediaType: 'reel',
				mediaUrls: ['https://cdn.example/reel.mp4'],
			});
			return { data: pending };
		},
	);
	assert.deepEqual((await new Postoo().execute.call(context))[0][0].json, pending);
});

test('checks a publish operation using a read-only request', async () => {
	const published = {
		status: 'published',
		platform: 'facebook',
		publishId: 'publish-123',
		externalPostId: '4567',
	};
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'getPublishStatus',
			publishId: 'publish-123',
		},
		async (_credential, request) => {
			assert.equal(request.method, 'GET');
			assert.equal(request.url, '/publish/publish-123');
			return { data: published };
		},
	);
	assert.deepEqual((await new Postoo().execute.call(context))[0][0].json, published);
});

test('passes Meta details and the Postoo request ID through to the failure item', async () => {
	const providerError = {
		code: 100,
		error_subcode: 2207026,
		message: 'Fetch failed',
		error_user_msg: 'Check the media URL',
		fbtrace_id: 'trace-123',
	};
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'getPublishStatus',
			publishId: 'publish-123',
		},
		async () => {
			throw {
				response: {
					body: {
						error: {
							code: 'publish_rejected',
							requestId: 'request-123',
							details: { providerError },
						},
					},
				},
			};
		},
		true,
	);
	assert.deepEqual((await new Postoo().execute.call(context))[0][0].json, {
		error: 'publish_rejected',
		message: getPostooErrorMessage('publish_rejected'),
		requestId: 'request-123',
		providerError,
	});
});

test('routes a wrapped n8n HTTP rejection to the error output without losing diagnostics', async () => {
	const { NodeApiError } = require('n8n-workflow');
	const providerError = { code: 100, error_subcode: 2207026, fbtrace_id: 'trace-123' };
	const context = createNodeContext(
		{ resource: 'post', operation: 'getPublishStatus', publishId: 'publish-123' },
		async () => {
			const error = Object.assign(new Error('Meta rejected the Reel'), {
				response: {
					status: 422,
					data: {
						error: {
							code: 'publish_rejected',
							requestId: 'request-123',
							details: { publishId: 'publish-123', publishRequestId: 'origin-123', providerError },
						},
					},
				},
			});
			throw new NodeApiError(context.getNode(), error);
		},
		true,
		{ onError: 'continueErrorOutput' },
	);
	const [[item]] = await new Postoo().execute.call(context);
	assert(item.error instanceof NodeApiError);
	assert.deepEqual(item.json, {
		error: 'publish_rejected',
		message: getPostooErrorMessage('publish_rejected'),
		requestId: 'request-123',
		publishId: 'publish-123',
		publishRequestId: 'origin-123',
		providerError,
	});
	assert.deepEqual(item.error.context.data.providerError, providerError);
});

test('opts an Instagram image into processing and returns its operation and container IDs', async () => {
	const request = async (_credential, options) => {
		assert.equal(options.body.allowProcessing, true);
		assert.equal(options.headers['Idempotency-Key'], 'stable-instagram-key');
		return {
			data: {
				status: 'processing',
				externalPostId: null,
				publishId: 'pub-image',
				creationId: '1234',
				retryAfter: 60,
				platform: 'instagram',
			},
		};
	};
	const context = createNodeContext(
		{
			resource: 'post',
			operation: 'publish',
			socialAccountId: 'ig',
			content: 'Caption',
			mediaUrl: 'https://example.test/card.png',
			allowProcessing: true,
			idempotencyKey: 'stable-instagram-key',
		},
		request,
	);
	const [[item]] = await new Postoo().execute.call(context);
	assert.deepEqual(item.json, {
		status: 'processing',
		externalPostId: null,
		publishId: 'pub-image',
		creationId: '1234',
		retryAfter: 60,
		platform: 'instagram',
	});
	assert.deepEqual(
		getPostooErrorDetails({
			error: {
				code: 'media_not_ready_timeout',
				requestId: 'req',
				details: { publishId: 'pub-image', creationId: '1234' },
			},
		}),
		{
			code: 'media_not_ready_timeout',
			requestId: 'req',
			publishId: 'pub-image',
			creationId: '1234',
		},
	);
});
