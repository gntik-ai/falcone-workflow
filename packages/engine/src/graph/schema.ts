import { TASK_TYPES } from './types.js';

/** Runtime beta overlay. Immutable alpha contract files and their pins stay intact. */
export const onErrorSchema = {type:'object',additionalProperties:false,required:['next'],properties:{next:{type:'string',minLength:1}}};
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

export const approvalFormSchema = {
  type:'array',minItems:1,maxItems:20,items:{type:'object',additionalProperties:false,required:['name','label','type'],properties:{
    name:{type:'string'},label:{type:'string',minLength:1},type:{enum:['text','number','boolean','date','choice']},required:{type:'boolean'},
    options:{type:'array',minItems:1,maxItems:50,items:{type:'string'}},maxLength:{type:'integer',minimum:1},
  }},
};
export const approvalNoticesSchema = {
  type:'object',additionalProperties:false,required:['task'],properties:{
    task:{type:'object',additionalProperties:false,required:['taskType'],properties:{
      taskType:{enum:TASK_TYPES},input:{type:'object'},
    }},
    onStart:{type:'boolean'},remindAfter:{type:'string'},repeatEvery:{type:'string'},
    maxReminders:{type:'integer',minimum:1,maximum:10},
  },
};
export const approvalSchema = {type:'object',additionalProperties:false,required:['id','type'],properties:{id:{type:'string',minLength:1},type:{const:'approval'},form:approvalFormSchema,notices:approvalNoticesSchema,next:{type:'string',minLength:1},onError:onErrorSchema,timeout:{type:'string',minLength:1},onTimeout:{enum:['fail','reject']},name:{type:'string'},description:{type:'string'}}};

/** The child is pinned: a run never changes version after publication. */
export const subFlowSchema = {
  type:'object',additionalProperties:false,required:['id','type','flowRef','definitionVersion','compiledPlanHash'],
  properties: {
    id:{type:'string',minLength:1},type:{const:'sub-flow'},name:{type:'string'},description:{type:'string'},next:{type:'string',minLength:1},onError:onErrorSchema,
    flowRef:{type:'string',minLength:1},definitionVersion:{type:'string',minLength:1},
    compiledPlanHash:{type:'string',pattern:'^sha256:[a-f0-9]{64}$'},input:{type:'object'},
  },
};

/** The body is a single task or sub-flow, never an arbitrary graph. */
export const mapSchema = (taskSchema: object, childSchema: object) => ({
  type: 'object', additionalProperties: false,
  required: ['id', 'type', 'collection', 'maxItems', 'maxConcurrency', 'failurePolicy', 'body'],
  properties: {
    id: {type:'string',minLength:1}, type: {const:'map'}, name:{type:'string'}, description:{type:'string'}, next:{type:'string',minLength:1}, onError:onErrorSchema,
    collection:{type:'string',minLength:1}, maxItems:{type:'integer',minimum:1,maximum:200}, maxConcurrency:{type:'integer',minimum:1,maximum:10},
    failurePolicy:{type:'object',additionalProperties:false,required:['mode'],properties:{mode:{enum:['fail-fast','continue']}}},
    body: {oneOf: [taskSchema, childSchema], not: {required: ['onError']}},
  },
});

/** Run lifecycle fields extend only the runtime graph contract. */
export const runLifecycleSchema = (taskSchema: {properties: Record<string, unknown>}) => ({
  timeout: {type:'string'},
  onFailure: {...taskSchema,properties:{...taskSchema.properties,next:false,onError:false}},
});

/** Message keys are expressions; their bounded text result is pinned on activation. */
export const messageWaitSchema = {
  type:'object',additionalProperties:false,required:['id','type','message','key','timeout'],
  properties: {
    id:{type:'string',minLength:1},type:{const:'message-wait'},name:{type:'string'},description:{type:'string'},
    message:{type:'string',pattern:'^[a-z0-9._-]{1,100}$'},key:{type:'string',minLength:1},timeout:{type:'string',minLength:1},
    onTimeout:{enum:['fail','continue']},next:{type:'string',minLength:1},onError:onErrorSchema,
  },
};
