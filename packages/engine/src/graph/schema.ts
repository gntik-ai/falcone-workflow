/** Runtime beta overlay. Immutable alpha contract files and their pins stay intact. */
export const retryPolicySchema = {
  type: 'object', additionalProperties: false,
  properties: {
    maxAttempts: {type:'integer',minimum:1,maximum:20},
    initialInterval: {type:'string'}, maximumInterval: {type:'string'},
    backoffCoefficient: {type:'number',minimum:1},
    nonRetryableErrors: {type:'array',items:{type:'string',minLength:1}},
    retryAmbiguous: {type:'boolean'},
    timeouts: {type:'object',additionalProperties:false,properties:{startToClose:{type:'string'},scheduleToClose:{type:'string'},heartbeat:{type:'string'}}},
  },
};
export const waitSchema = {
  type:'object',additionalProperties:false,required:['id','type','duration'],
  properties: {
    id:{type:'string',minLength:1},type:{const:'wait'},duration:{type:'string',minLength:1},
    next:{type:'string',minLength:1},name:{type:'string'},description:{type:'string'},
  },
};

export const approvalSchema = {type:'object',additionalProperties:false,required:['id','type'],properties:{id:{type:'string',minLength:1},type:{const:'approval'},next:{type:'string',minLength:1},timeout:{type:'string',minLength:1},onTimeout:{enum:['fail','reject']},name:{type:'string'},description:{type:'string'}}};

/** The body is a single task, never an arbitrary graph. */
export const mapSchema = (taskSchema: object) => ({
  type: 'object', additionalProperties: false,
  required: ['id', 'type', 'collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body'],
  properties: {
    id: {type:'string',minLength:1}, type: {const:'map'}, name:{type:'string'}, description:{type:'string'}, next:{type:'string',minLength:1},
    collection:{type:'string',minLength:1}, maxItems:{type:'integer',minimum:1,maximum:200}, maxConcurrency:{type:'integer',minimum:1,maximum:10},
    failurePolicy:{type:'object',additionalProperties:false,required:['mode'],properties:{mode:{enum:['fail-fast','continue']}}},
    body: taskSchema,
  },
});

/** Run lifecycle fields extend only the runtime graph contract. */
export const runLifecycleSchema = (taskSchema: {properties: Record<string, unknown>}) => ({
  timeout: {type:'string'},
  onFailure: {...taskSchema,properties:{...taskSchema.properties,next:false}},
});
