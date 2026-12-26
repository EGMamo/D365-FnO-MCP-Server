// Availability, capacity, worker failure, freshness and authorization alerts.

param location string
param tags object
param namePrefix string

param actionGroupId string
param workspaceId string
param appInsightsId string

param siteId string
param siteHostName string
param planId string
@description('Resource ID of the worker scheduler. Empty when no worker is deployed: the worker alerts are then left out.')
param schedulerId string

@description('Raise an alert when no acquisition run has succeeded within this window. Log alert windows only accept fixed sizes.')
@allowed(['PT6H', 'P1D', 'P2D'])
param freshnessWindow string

@description('Deploy the freshness alert. Off when runs do not start every day, since freshnessWindow cannot exceed 2 days.')
param freshnessAlert bool = true

@description('401 responses per 15 minutes that count as repeated authentication failures.')
param authFailureThreshold int

@description('Run the /live availability test from 2 locations every 15 minutes instead of 3 every 5 minutes. Standard tests bill per run.')
param availabilityTestCheap bool

var actions = [{ actionGroupId: actionGroupId }]

// ── API ────────────────────────────────────────────────────────────────────
// /health is readiness, and answers 503 `starting` for the 8 to 15 minutes each instance needs to
// load the bundle after a restart, a scale-out or a slot swap. Neither alert below may fire on that
// alone; a server that is down, or stops answering, is caught by the /live availability test.

// Fires only when the site was never fully healthy for a whole window: the bundle failed to load, or
// readiness stayed down after it had loaded. Must stay well above the slowest expected bundle load.
var readinessWindow = 'PT30M'

resource healthCheck 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-api-health-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'App Service health checks on /health have not passed once in 30 minutes: the active bundle did not materialize, or the server stayed unready after loading it. A restart or deployment alone does not fire this; loading takes about 12 minutes.'
    severity: 1
    enabled: true
    scopes: [siteId]
    evaluationFrequency: 'PT5M'
    windowSize: readinessWindow
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'health'
          metricName: 'HealthCheckStatus'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'LessThan'
          threshold: 100
          // Maximum: one fully healthy minute in the window means the site was ready.
          timeAggregation: 'Maximum'
        }
      ]
    }
    actions: actions
  }
}

// A log alert rather than the Http5xx metric: the metric has no path dimension, so it counted the
// health and availability probes answered 503 `starting` while the bundle loads. Always On pings
// to / are platform traffic too. Client requests that fail during startup still count.
resource serverErrors 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: 'alert-api-5xx-${namePrefix}'
  location: location
  tags: tags
  properties: {
    description: 'The API is returning server errors to clients (more than 10 in 15 minutes). Probes on /health and /live and Always On pings are not counted.'
    severity: 2
    enabled: true
    scopes: [workspaceId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: 'AppServiceHTTPLogs | where _ResourceId =~ "${toLower(siteId)}" and ScStatus >= 500 and CsUriStem !in~ ("/health", "/live") and UserAgent != "AlwaysOn"'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 10
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroupId] }
  }
}

// The metric rule that alert-api-5xx replaced, kept only so an incremental deployment turns it off
// (a removed resource would stay in Azure, still firing). Remove this block once every environment
// has been redeployed, then delete the rule from Azure.
resource legacyServerErrors 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-api-5xx-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'Replaced by the alert-api-5xx log alert, which leaves out /health and /live probes. Disabled.'
    severity: 2
    enabled: false
    scopes: [siteId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'http5xx'
          metricName: 'Http5xx'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'GreaterThan'
          threshold: 10
          timeAggregation: 'Total'
        }
      ]
    }
    actions: actions
  }
}

var testLocations = [
  { Id: 'emea-nl-ams-azr' }
  { Id: 'us-va-ash-azr' }
  { Id: 'apac-sg-sin-azr' }
]
// The test name stays as first deployed so the change updates it in place.
var webTestName = 'webtest-api-health-${namePrefix}'

resource availabilityTest 'Microsoft.Insights/webtests@2022-06-15' = {
  name: webTestName
  location: location
  tags: union(tags, { 'hidden-link:${appInsightsId}': 'Resource' })
  kind: 'standard'
  properties: {
    SyntheticMonitorId: webTestName
    // Liveness, not readiness: /health answers 503 for minutes after every restart, which says
    // nothing about an outage. Never becoming ready is the job of alert-api-health.
    Name: 'API /live'
    Enabled: true
    Frequency: availabilityTestCheap ? 900 : 300
    Timeout: 30
    Kind: 'standard'
    RetryEnabled: true
    Locations: take(testLocations, availabilityTestCheap ? 2 : 3)
    Request: {
      RequestUrl: 'https://${siteHostName}/live'
      HttpVerb: 'GET'
      ParseDependentRequests: false
    }
    ValidationRules: {
      ExpectedHttpStatusCode: 200
      SSLCheck: true
      SSLCertRemainingLifetimeCheck: 14
    }
  }
}

resource availability 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-api-availability-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'The public /live endpoint is unreachable from at least two test locations: the server is down, crashing or blocked.'
    severity: 1
    enabled: true
    scopes: [availabilityTest.id, appInsightsId]
    evaluationFrequency: availabilityTestCheap ? 'PT5M' : 'PT1M'
    // At least one test interval, so every window holds a result from each location.
    windowSize: availabilityTestCheap ? 'PT15M' : 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.WebtestLocationAvailabilityCriteria'
      webTestId: availabilityTest.id
      componentId: appInsightsId
      failedLocationCount: 2
    }
    actions: actions
  }
}

resource planCpu 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-api-cpu-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'The App Service plan is under sustained CPU pressure.'
    severity: 2
    enabled: true
    scopes: [planId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'cpu'
          metricName: 'CpuPercentage'
          metricNamespace: 'Microsoft.Web/serverfarms'
          operator: 'GreaterThan'
          threshold: 85
          timeAggregation: 'Average'
        }
      ]
    }
    actions: actions
  }
}

resource planMemory 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-api-memory-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'The App Service plan is under sustained memory pressure.'
    severity: 2
    enabled: true
    scopes: [planId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'memory'
          metricName: 'MemoryPercentage'
          metricNamespace: 'Microsoft.Web/serverfarms'
          operator: 'GreaterThan'
          threshold: 85
          timeAggregation: 'Average'
        }
      ]
    }
    actions: actions
  }
}

resource authFailures 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: 'alert-api-auth-failures-${namePrefix}'
  location: location
  tags: tags
  properties: {
    description: 'Repeated 401 responses: a client is using a revoked key or someone is guessing keys.'
    severity: 2
    enabled: true
    scopes: [workspaceId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: 'AppServiceHTTPLogs | where _ResourceId =~ "${toLower(siteId)}" and ScStatus == 401'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: authFailureThreshold
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroupId] }
  }
}

// ── Storage ────────────────────────────────────────────────────────────────
resource storageDenied 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: 'alert-storage-authz-${namePrefix}'
  location: location
  tags: tags
  properties: {
    description: 'Blob requests were denied: an identity lost its role, or a component tried to write where it may not.'
    severity: 2
    enabled: true
    scopes: [workspaceId]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: 'StorageBlobLogs | where StatusCode == 403'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroupId] }
  }
}

// ── Worker ─────────────────────────────────────────────────────────────────
resource workerFailed 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(schedulerId)) {
  name: 'alert-worker-run-failed-${namePrefix}'
  location: 'global'
  tags: tags
  properties: {
    description: 'A scheduled acquisition run failed, timed out or was rejected by validation. The active bundle is unchanged.'
    severity: 2
    enabled: true
    scopes: [schedulerId]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT1H'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'failed'
          metricName: 'RunsFailed'
          metricNamespace: 'Microsoft.Logic/workflows'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
        }
      ]
    }
    actions: actions
  }
}

resource stale 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = if (freshnessAlert && !empty(schedulerId)) {
  name: 'alert-worker-freshness-${namePrefix}'
  location: location
  tags: tags
  properties: {
    description: 'No acquisition run has succeeded within the freshness objective; the served index is getting stale.'
    severity: 2
    enabled: true
    scopes: [workspaceId]
    evaluationFrequency: 'PT1H'
    windowSize: freshnessWindow
    criteria: {
      allOf: [
        {
          query: 'AzureDiagnostics | where ResourceProvider == "MICROSOFT.LOGIC" and _ResourceId =~ "${toLower(schedulerId)}" and OperationName == "Microsoft.Logic/workflows/workflowRunCompleted" and status_s == "Succeeded"'
          timeAggregation: 'Count'
          operator: 'LessThan'
          threshold: 1
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroupId] }
  }
}
